<template>
  <div class="saved-sets-list">
    <DataTable
      :value="filteringStore.savedSets"
      data-key="id"
      stripedRows
      paginator
      :rows="10"
      :rowsPerPageOptions="[5, 10, 20, 50]"
      showGridlines
      :resizableColumns="true"
      columnResizeMode="fit"
      :rowHover="true"
      :scrollable="true"
      :loading="filteringStore.savedSetsLoading"
    >
      <template #empty>
        <div class="empty-msg">
          <i class="pi pi-bookmark empty-icon" aria-hidden="true" />
          <p v-if="filteringStore.savedSetsLoading">Loading saved sets…</p>
          <template v-else>
            <h3>No saved sets</h3>
            <p>
              Create one from the <strong>Filtering</strong> tab (filtered results) or the
              <strong>Designs</strong> tab (selected designs).
            </p>
          </template>
        </div>
      </template>
      <Column field="name" header="Name" sortable style="min-width: 12rem" />
      <Column field="created_at" header="Created" sortable style="min-width: 10rem">
        <template #body="{ data }">
          {{ formatDate(data.created_at) }}
        </template>
      </Column>
      <Column header="Source Runs" style="min-width: 10rem">
        <template #body="{ data }">
          {{ formatSourceRuns(data.source_run_ids) }}
        </template>
      </Column>
      <Column field="design_count" header="Design Count" sortable style="min-width: 8rem">
        <template #body="{ data }">
          {{ data.design_count }} / {{ data.total_input }}
        </template>
      </Column>
      <Column header="Actions" style="min-width: 22rem" :frozen="true" alignFrozen="right">
        <template #body="{ data }">
          <div class="saved-set-actions">
            <Button
              icon="pi pi-eye"
              severity="secondary"
              text
              v-tooltip.top="'View designs'"
              @click="emit('view-designs', data.id)"
            />
            <Button
              icon="pi pi-pencil"
              severity="secondary"
              text
              v-tooltip.top="'Rename'"
              @click="openRenameDialog(data)"
            />
            <Button
              icon="pi pi-download"
              severity="secondary"
              text
              v-tooltip.top="'Download ZIP'"
              @click="downloadSavedSet(data.id)"
            />
            <Button
              icon="pi pi-replay"
              severity="secondary"
              text
              :loading="restoringId === data.id"
              :disabled="restoringId !== null"
              v-tooltip.top="'Restore selection (load this set\'s runs and tick its designs)'"
              @click="restoreSet(data, false)"
            />
            <Button
              icon="pi pi-plus-circle"
              severity="secondary"
              text
              :disabled="restoringId !== null"
              v-tooltip.top="'Add to current selection'"
              @click="restoreSet(data, true)"
            />
            <Button
              icon="pi pi-filter"
              severity="secondary"
              text
              :disabled="!hasFilterRecipe(data)"
              v-tooltip.top="
                hasFilterRecipe(data)
                  ? 'Load this set\'s filters and ranking into the Filtering tab'
                  : 'This set was saved from a hand-picked selection and has no filter recipe'
              "
              @click="reapplyFilters(data)"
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
      header="Rename saved set"
      :style="{ width: 'min(28rem, 95vw)' }"
      :closable="true"
      @hide="onRenameDialogHide"
    >
      <div class="rename-field">
        <label for="saved-set-rename-input">Name</label>
        <InputText
          id="saved-set-rename-input"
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
import { useToast } from 'primevue/usetoast'
import { useConfirm } from 'primevue/useconfirm'
import { useDesignsStore, useFilteringStore, useRunsStore } from '../stores'
import { designDedupeKey } from '../utils/designKey'
import { savedSetsApi } from '../webapi'
import type { Design } from '../types/store'
import type { FilteringRunRequestDto, SavedSetDesignRowDto, SavedSetDto } from '../webapi'
import { formatSourceRunNames } from '../utils/runDisplay'

const emit = defineEmits<{
  'view-designs': [id: string]
  'reapply-filters': []
}>()

const filteringStore = useFilteringStore()
const runsStore = useRunsStore()
const designsStore = useDesignsStore()
const toast = useToast()
const confirm = useConfirm()

function formatDate(createdAt: string): string {
  const d = new Date(createdAt)
  if (Number.isNaN(d.getTime())) return createdAt
  return d.toLocaleString()
}

function formatSourceRuns(sourceRunIds: string[] | undefined): string {
  return formatSourceRunNames(sourceRunIds, runsStore.availableRuns)
}

// --- Rename ---

const renameDialogVisible = ref(false)
const renameValue = ref('')
const renaming = ref(false)
const pendingRenameSet = ref<SavedSetDto | null>(null)

function openRenameDialog(set: SavedSetDto) {
  pendingRenameSet.value = set
  renameValue.value = set.name
  renameDialogVisible.value = true
}

function onRenameDialogHide() {
  pendingRenameSet.value = null
  renameValue.value = ''
}

async function confirmRename() {
  const set = pendingRenameSet.value
  const name = renameValue.value.trim()
  if (!set || !name) return
  renaming.value = true
  try {
    const updated = await savedSetsApi.rename(set.id, name)
    const idx = filteringStore.savedSets.findIndex((s) => s.id === set.id)
    if (idx >= 0) {
      filteringStore.savedSets.splice(idx, 1, updated)
    }
    toast.add({
      severity: 'success',
      summary: 'Renamed',
      detail: `Saved set renamed to "${updated.name}".`,
      life: 4000
    })
    renameDialogVisible.value = false
  } catch (error) {
    console.error('Rename saved set failed:', error)
    toast.add({
      severity: 'error',
      summary: 'Rename failed',
      detail: error instanceof Error ? error.message : 'Request failed',
      life: 5000
    })
  } finally {
    renaming.value = false
  }
}

// --- Delete ---

const deletingId = ref<string | null>(null)

function confirmDelete(set: SavedSetDto) {
  confirm.require({
    header: 'Delete saved set',
    message: `Delete saved set "${set.name}"? This cannot be undone.`,
    icon: 'pi pi-exclamation-triangle',
    rejectProps: { label: 'Cancel', severity: 'secondary', outlined: true },
    acceptProps: { label: 'Delete', severity: 'danger' },
    accept: () => doDelete(set)
  })
}

async function doDelete(set: SavedSetDto) {
  deletingId.value = set.id
  try {
    await filteringStore.deleteSavedSet(set.id)
    toast.add({
      severity: 'success',
      summary: 'Deleted',
      detail: `Saved set "${set.name}" deleted.`,
      life: 4000
    })
  } catch (error) {
    console.error('Delete saved set failed:', error)
    toast.add({
      severity: 'error',
      summary: 'Delete failed',
      detail: error instanceof Error ? error.message : 'Request failed',
      life: 5000
    })
  } finally {
    deletingId.value = null
  }
}

// --- Download ---

function downloadSavedSet(id: string) {
  window.open(savedSetsApi.getDownloadUrl(id), '_blank')
}

// --- Restore / add to selection ---

type Member = Pick<SavedSetDesignRowDto, 'run_id' | 'design_id' | 'source_path'>

const restoringId = ref<string | null>(null)

// A merged run can hold one design_id twice, told apart only by source_path, so match on
// that whenever the saved member has one.
function matchMembers(members: Member[]): Design[] {
  const full = new Map<string, Design[]>()
  const short = new Map<string, Design[]>()
  for (const d of designsStore.designs) {
    const sp = (d as Record<string, unknown>).source_path as string | undefined
    for (const [map, key] of [
      [full, designDedupeKey(d.run_id, d.design_id, sp)],
      [short, designDedupeKey(d.run_id, d.design_id)]
    ] as const) {
      const list = map.get(key)
      if (list) list.push(d)
      else map.set(key, [d])
    }
  }
  const out = new Set<Design>()
  for (const m of members) {
    const hits = m.source_path
      ? full.get(designDedupeKey(m.run_id, m.design_id, m.source_path))
      : short.get(designDedupeKey(m.run_id, m.design_id))
    hits?.forEach((d) => out.add(d))
  }
  return [...out]
}

async function restoreSet(set: SavedSetDto, add: boolean) {
  restoringId.value = set.id
  try {
    const { designs: members } = await savedSetsApi.getDesigns(set.id)
    if (runsStore.runs.length === 0) await runsStore.fetchRuns()
    const known = new Set(runsStore.runs.map((r) => String(r.run_id)))
    const wanted = [...new Set(members.map((m) => String(m.run_id)))]
    const presentRunIds = wanted.filter((id) => known.has(id))
    const missingRuns = wanted.length - presentRunIds.length
    if (presentRunIds.length === 0) {
      toast.add({
        severity: 'warn',
        summary: 'Nothing to restore',
        detail: `None of "${set.name}"'s runs are ingested on this server.`,
        life: 6000
      })
      return
    }

    // Snapshot before selectedRunIds changes: under select-all the real selection lives in
    // excludedKeys, which setSelectedRunIds would otherwise prune against the old rows.
    const existing: Member[] = add ? designsStore.selectedDesigns : []
    const runIds = add
      ? [...new Set([...designsStore.selectedRunIds.map(String), ...presentRunIds])]
      : presentRunIds

    // A live filter would hide members from filteredDesigns, and so drop them from the selection.
    filteringStore.clearAppliedFilters()
    designsStore.bestMpnnOnly = false
    designsStore.setSelectedRunIds(runIds)
    await designsStore.flushSelectedRunIds()

    const presentMembers = members.filter((m) => known.has(String(m.run_id)))
    const matched = matchMembers([...existing, ...presentMembers])
    designsStore.selectDesigns(matched)

    const missingDesigns = presentMembers.length - matchMembers(presentMembers).length
    const warnings = [
      missingRuns > 0 ? `${missingRuns} run(s) not ingested` : '',
      missingDesigns > 0 ? `${missingDesigns} design(s) not found` : ''
    ].filter(Boolean)
    toast.add({
      severity: warnings.length ? 'warn' : 'success',
      summary: add ? 'Added to selection' : 'Selection restored',
      detail:
        `${matched.length} design(s) selected across ${runIds.length} run(s)` +
        (warnings.length ? ` (${warnings.join(', ')}).` : '.'),
      life: 6000
    })
  } catch (error) {
    console.error('Restore saved set failed:', error)
    toast.add({
      severity: 'error',
      summary: 'Restore failed',
      detail: error instanceof Error ? error.message : 'Request failed',
      life: 5000
    })
  } finally {
    restoringId.value = null
  }
}

// --- Reapply filters ---

// Sets saved from a hand-picked selection carry only {source: 'mcp_create', design_keys}.
// loadRecipe on that would blank the filters and turn diversity on (apply_diversity is absent).
function hasFilterRecipe(set: SavedSetDto): boolean {
  const fp = (set.filter_params ?? {}) as Record<string, unknown>
  return fp.source !== 'mcp_create' && ('filters' in fp || 'metrics' in fp)
}

function reapplyFilters(set: SavedSetDto) {
  filteringStore.loadRecipe(set.filter_params as FilteringRunRequestDto)
  emit('reapply-filters')
}
</script>

<style scoped>
.saved-sets-list {
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.saved-set-actions {
  display: flex;
  align-items: center;
  gap: 0.25rem;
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
