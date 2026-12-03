<template>
  <div class="saved-filters-list">
    <DataTable
      :value="filteringStore.savedFilters"
      data-key="id"
      stripedRows
      paginator
      :rows="10"
      :rowsPerPageOptions="[5, 10, 20, 50]"
      showGridlines
      :rowHover="true"
      :scrollable="true"
      :loading="filteringStore.savedFiltersLoading"
    >
      <template #empty>
        <div class="empty-msg">
          <i class="pi pi-filter empty-icon" aria-hidden="true" />
          <p v-if="filteringStore.savedFiltersLoading">Loading saved filters…</p>
          <template v-else>
            <h3>No saved filters</h3>
            <p>Build a filter recipe above and use <strong>Save filters</strong>.</p>
          </template>
        </div>
      </template>
      <Column field="name" header="Name" sortable style="min-width: 12rem" />
      <Column header="Filter stack" style="min-width: 20rem">
        <template #body="{ data }">
          <div class="recipe-summary" v-tooltip.top="summaryTooltip(data)">
            <template v-for="(item, idx) in visibleSummary(data)" :key="idx">
              <i v-if="idx > 0" class="pi pi-angle-right recipe-summary__arrow" aria-hidden="true" />
              <Tag
                :value="item.label"
                :severity="summarySeverity(item)"
                :class="[
                  'recipe-summary__tag',
                  { 'recipe-summary__tag--soft': item.kind === 'diversity' || item.kind === 'mpnn' },
                  { 'recipe-summary__tag--disabled': !item.enabled }
                ]"
              />
            </template>
            <Tag
              v-if="hiddenCount(data) > 0"
              :value="`+${hiddenCount(data)}`"
              severity="secondary"
              class="recipe-summary__tag"
            />
            <span v-if="summarize(data).length === 0" class="recipe-summary__empty">
              No filters
            </span>
          </div>
        </template>
      </Column>
      <Column field="created_at" header="Created" sortable style="min-width: 10rem">
        <template #body="{ data }">
          {{ formatDate(data.created_at) }}
        </template>
      </Column>
      <Column field="is_favorite" header="Favourite" sortable style="min-width: 7rem">
        <template #body="{ data }">
          <Button
            :icon="data.is_favorite ? 'pi pi-star-fill' : 'pi pi-star'"
            :class="data.is_favorite ? 'favourite-on' : ''"
            severity="secondary"
            text
            rounded
            :aria-label="data.is_favorite ? 'Remove from presets' : 'Add to presets'"
            v-tooltip.top="data.is_favorite ? 'Remove from presets' : 'Add to presets'"
            :loading="togglingId === data.id"
            @click="toggleFavourite(data)"
          />
        </template>
      </Column>
      <Column header="Actions" style="min-width: 10rem" :frozen="true" alignFrozen="right">
        <template #body="{ data }">
          <div class="saved-filter-actions">
            <Button
              icon="pi pi-filter"
              severity="secondary"
              text
              v-tooltip.top="'Apply (load into Filtering tab)'"
              @click="applyFilter(data)"
            />
            <Button
              icon="pi pi-pencil"
              severity="secondary"
              text
              v-tooltip.top="'Rename'"
              @click="openRenameDialog(data)"
            />
            <Button
              icon="pi pi-trash"
              severity="danger"
              text
              v-tooltip.top="'Delete'"
              :loading="deletingId === data.id"
              @click="confirmDelete(data)"
            />
          </div>
        </template>
      </Column>
    </DataTable>

    <Dialog
      v-model:visible="renameDialogVisible"
      modal
      header="Rename saved filter"
      :style="{ width: 'min(28rem, 95vw)' }"
      :closable="true"
      @hide="onRenameDialogHide"
    >
      <div class="rename-field">
        <label for="saved-filter-rename-input">Name</label>
        <InputText
          id="saved-filter-rename-input"
          v-model="renameValue"
          class="rename-input"
          @keyup.enter="confirmRename"
        />
      </div>
      <template #footer>
        <Button
          label="Cancel"
          severity="secondary"
          outlined
          @click="renameDialogVisible = false"
        />
        <Button
          label="Rename"
          icon="pi pi-check"
          :loading="renaming"
          :disabled="!renameValue.trim()"
          @click="confirmRename"
        />
      </template>
    </Dialog>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import DataTable from 'primevue/datatable'
import Column from 'primevue/column'
import Button from 'primevue/button'
import Dialog from 'primevue/dialog'
import InputText from 'primevue/inputtext'
import Tag from 'primevue/tag'
import { useToast } from 'primevue/usetoast'
import { useConfirm } from 'primevue/useconfirm'
import { useFilteringStore } from '../stores'
import { summarizeRecipe, type RecipeSummaryItem } from '../utils/filterLabel'
import type { FilteringRunRequestDto, SavedFilterDto } from '../webapi'

const filteringStore = useFilteringStore()
const toast = useToast()
const confirm = useConfirm()

// --- Filter-stack summary ---

/** Past this, a long recipe would stretch the row; the rest go in the tooltip. */
const MAX_SUMMARY_TAGS = 4

function summarize(filter: SavedFilterDto): RecipeSummaryItem[] {
  return summarizeRecipe(filter.params)
}

function visibleSummary(filter: SavedFilterDto): RecipeSummaryItem[] {
  return summarize(filter).slice(0, MAX_SUMMARY_TAGS)
}

function hiddenCount(filter: SavedFilterDto): number {
  return Math.max(0, summarize(filter).length - MAX_SUMMARY_TAGS)
}

function summaryTooltip(filter: SavedFilterDto): string {
  const items = summarize(filter)
  if (items.length === 0) return 'No filters in this recipe'
  return items.map((i) => (i.enabled ? i.label : `${i.label} (off)`)).join('  →  ')
}

function summarySeverity(item: RecipeSummaryItem): string {
  if (!item.enabled) return 'secondary'
  if (item.kind === 'diversity' || item.kind === 'mpnn') return 'warn'
  if (item.kind === 'ranking') return 'secondary'
  return 'info'
}

function formatDate(createdAt: string): string {
  const d = new Date(createdAt)
  if (Number.isNaN(d.getTime())) return createdAt
  return d.toLocaleString()
}

function errorToast(summary: string, error: unknown) {
  console.error(`${summary}:`, error)
  toast.add({
    severity: 'error',
    summary,
    detail: error instanceof Error ? error.message : 'Request failed',
    life: 5000
  })
}

// --- Apply ---

function applyFilter(filter: SavedFilterDto) {
  filteringStore.loadRecipe(filter.params as FilteringRunRequestDto)
  toast.add({
    severity: 'success',
    summary: 'Filter applied',
    detail: `Loaded "${filter.name}" into the Filtering tab.`,
    life: 4000
  })
}

// --- Favourite ---

const togglingId = ref<string | null>(null)

async function toggleFavourite(filter: SavedFilterDto) {
  togglingId.value = filter.id
  try {
    await filteringStore.updateSavedFilter(filter.id, { is_favorite: !filter.is_favorite })
  } catch (error) {
    errorToast('Update failed', error)
  } finally {
    togglingId.value = null
  }
}

// --- Rename ---

const renameDialogVisible = ref(false)
const renameValue = ref('')
const renaming = ref(false)
const pendingRenameFilter = ref<SavedFilterDto | null>(null)

function openRenameDialog(filter: SavedFilterDto) {
  pendingRenameFilter.value = filter
  renameValue.value = filter.name
  renameDialogVisible.value = true
}

function onRenameDialogHide() {
  pendingRenameFilter.value = null
  renameValue.value = ''
}

async function confirmRename() {
  const filter = pendingRenameFilter.value
  const name = renameValue.value.trim()
  if (!filter || !name) return
  renaming.value = true
  try {
    const updated = await filteringStore.updateSavedFilter(filter.id, { name })
    toast.add({
      severity: 'success',
      summary: 'Renamed',
      detail: `Saved filter renamed to "${updated.name}".`,
      life: 4000
    })
    renameDialogVisible.value = false
  } catch (error) {
    errorToast('Rename failed', error)
  } finally {
    renaming.value = false
  }
}

// --- Delete ---

const deletingId = ref<string | null>(null)

function confirmDelete(filter: SavedFilterDto) {
  confirm.require({
    header: 'Delete saved filter',
    message: `Delete saved filter "${filter.name}"? This cannot be undone.`,
    icon: 'pi pi-exclamation-triangle',
    rejectProps: { label: 'Cancel', severity: 'secondary', outlined: true },
    acceptProps: { label: 'Delete', severity: 'danger' },
    accept: () => doDelete(filter)
  })
}

async function doDelete(filter: SavedFilterDto) {
  deletingId.value = filter.id
  try {
    await filteringStore.deleteSavedFilter(filter.id)
    toast.add({
      severity: 'success',
      summary: 'Deleted',
      detail: `Saved filter "${filter.name}" deleted.`,
      life: 4000
    })
  } catch (error) {
    errorToast('Delete failed', error)
  } finally {
    deletingId.value = null
  }
}
</script>

<style scoped>
.saved-filters-list {
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.saved-filter-actions {
  display: flex;
  align-items: center;
  gap: 0.25rem;
}

/* Mirrors FilterChainSummary's chain so a stored recipe reads the same way as the live one,
   minus the click-to-toggle behaviour, which a stored recipe has no equivalent for. */
.recipe-summary {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  flex-wrap: wrap;
}

.recipe-summary__arrow {
  font-size: 0.65rem;
  color: #adb5bd;
}

.recipe-summary__tag {
  font-size: 0.75rem;
}

.recipe-summary__tag--soft {
  font-style: italic;
}

.recipe-summary__tag--disabled {
  opacity: 0.5;
  text-decoration: line-through;
}

.recipe-summary__empty {
  font-size: 0.85rem;
  color: #6c757d;
}

/* The theme sets its own colour on a secondary text button, so the icon needs to be
   targeted directly rather than left to inherit from the button root. */
.favourite-on,
.favourite-on :deep(.p-button-icon) {
  color: #f59e0b;
}

.rename-field {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.rename-field label {
  font-weight: 600;
  color: #495057;
}

.rename-input {
  width: 100%;
}

.empty-msg {
  padding: 1.5rem;
  text-align: center;
  color: #6c757d;
}

.empty-msg h3 {
  margin: 0.5rem 0 0.25rem 0;
  color: #495057;
  font-size: 1.1rem;
}

.empty-icon {
  font-size: 3rem;
  color: #6c757d;
}
</style>
