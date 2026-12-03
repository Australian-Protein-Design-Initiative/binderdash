<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import Button from 'primevue/button'
import Dialog from 'primevue/dialog'
import InputText from 'primevue/inputtext'
import Select from 'primevue/select'
import { useToast } from 'primevue/usetoast'
import { useDesignsStore, useFilteringStore, useRunsStore } from '../stores'
import type { FilteringRunRequestDto, SavedFilterDto } from '../webapi'
import SavedFiltersList from './SavedFiltersList.vue'
import FilterSetBuilder from './FilterSetBuilder.vue'
import FilterChainSummary from './FilterChainSummary.vue'

const designsStore = useDesignsStore()
const runsStore = useRunsStore()
const filteringStore = useFilteringStore()
const toast = useToast()

onMounted(() => {
  filteringStore.fetchSavedFilters()
})

// Whole-recipe presets (filters + ranking + diversity), unlike the ranking-only presets
// inside FilterSetBuilder. Bound value is reset after applying so the same preset can be
// re-applied once the user has tweaked a threshold.
const selectedPreset = ref<SavedFilterDto | null>(null)

// The builder inputs a preset owns, in the same shape createSavedFilter serialises. The
// applied signature is snapshotted AFTER loadRecipe rather than taken from preset.params,
// because loadRecipe normalises what it loads (fills in `enabled`, defaults budget/alpha,
// resolves ranking_mode) and the normalised form is what the user then edits.
const recipeSignature = computed(() =>
  JSON.stringify({
    filters: filteringStore.filters,
    target_contact_groups: filteringStore.targetContactGroups,
    metrics: filteringStore.rankingMetrics,
    ranking_mode: filteringStore.rankingMode,
    budget: filteringStore.budget,
    alpha: filteringStore.alpha,
    size_buckets: filteringStore.sizeBuckets,
    apply_diversity: filteringStore.diversityEnabled,
    best_mpnn_only: designsStore.bestMpnnOnly
  })
)

const appliedSignature = ref<string | null>(null)
const presetModified = ref(false)

// Editing any filter, metric or budget means the builder no longer reflects the preset, so
// drop the selection rather than keep naming a preset the settings have diverged from.
watch(recipeSignature, (sig) => {
  if (appliedSignature.value !== null && sig !== appliedSignature.value) {
    appliedSignature.value = null
    selectedPreset.value = null
    presetModified.value = true
  }
})

// Keep the selected preset in sync if it is renamed, un-starred, or deleted below.
watch(
  () => filteringStore.favoriteFilters,
  (favs) => {
    if (!selectedPreset.value) return
    const match = favs.find((f) => f.id === selectedPreset.value!.id) ?? null
    selectedPreset.value = match
    if (!match) appliedSignature.value = null
  }
)

const presetPlaceholder = computed(() => {
  if (filteringStore.favoriteFilters.length === 0) {
    return '(none yet, star a favorite saved filter to add)'
  }
  return presetModified.value ? '(modified, no preset selected)' : '(select a preset)'
})

async function applyPreset(preset: SavedFilterDto | null) {
  if (!preset) return
  filteringStore.loadRecipe(preset.params as FilteringRunRequestDto)
  // Snapshot on the next tick so loadRecipe's own writes settle first, otherwise the
  // watcher sees them as a user edit and clears the selection we just made.
  await nextTick()
  appliedSignature.value = recipeSignature.value
  presetModified.value = false
  toast.add({
    severity: 'success',
    summary: 'Filter applied',
    detail: `Loaded "${preset.name}" into the Filtering tab.`,
    life: 4000
  })
}

const saveDialogVisible = ref(false)
const saveName = ref('')
const saving = ref(false)

async function confirmSave() {
  const name = saveName.value.trim()
  if (!name) return
  saving.value = true
  try {
    await filteringStore.createSavedFilter(name)
    toast.add({
      severity: 'success',
      summary: 'Saved',
      detail: `Filter "${name}" saved.`,
      life: 4000
    })
    saveDialogVisible.value = false
  } catch (error) {
    toast.add({
      severity: 'error',
      summary: 'Save failed',
      detail: error instanceof Error ? error.message : 'Request failed',
      life: 5000
    })
  } finally {
    saving.value = false
  }
}

// Run scope comes solely from the Designs tab's selection (see plan §7A — the
// Filtering tab no longer has its own run picker).
const activeRunNames = computed(() => {
  const byId = new Map(runsStore.availableRuns.map((r) => [r.run_id, r]))
  return designsStore.selectedRunIds.map((id) => byId.get(id)?.metadata?.name ?? id)
})

const activeDesignCount = computed(() => designsStore.designs.length)
</script>

<template>
  <div class="filtering-view">
    <div class="filtering-run-scope">
      <template v-if="designsStore.selectedRunIds.length > 0">
        Filtering <strong>{{ designsStore.selectedRunIds.length }}</strong> run(s),
        <strong>{{ activeDesignCount }}</strong> designs:
        <span class="filtering-run-scope__names">{{ activeRunNames.join(', ') }}</span>
      </template>
      <template v-else>
        No runs selected. Use the <strong>Select Runs</strong> tab to choose which runs
        to filter.
      </template>
    </div>

    <div class="filtering-presets">
      <label for="filter-preset-select">Presets</label>
      <Select
        v-model="selectedPreset"
        input-id="filter-preset-select"
        :options="filteringStore.favoriteFilters"
        option-label="name"
        data-key="id"
        :disabled="filteringStore.favoriteFilters.length === 0"
        :placeholder="presetPlaceholder"
        class="filtering-presets__select"
        @update:model-value="applyPreset"
      />
    </div>

    <FilterChainSummary v-if="designsStore.selectedRunIds.length > 0" />

    <FilterSetBuilder />

    <div class="filtering-saved">
      <div class="filtering-saved__header">
        <h3>Saved filters</h3>
        <Button
          label="Save filters"
          icon="pi pi-save"
          @click="saveName = ''; saveDialogVisible = true"
        />
      </div>
      <SavedFiltersList />
    </div>

    <Dialog
      v-model:visible="saveDialogVisible"
      modal
      header="Save filters"
      :style="{ width: 'min(28rem, 95vw)' }"
    >
      <div class="save-field">
        <label for="saved-filter-name-input">Name</label>
        <InputText
          id="saved-filter-name-input"
          v-model="saveName"
          class="save-input"
          @keyup.enter="confirmSave"
        />
      </div>
      <template #footer>
        <Button
          label="Cancel"
          severity="secondary"
          outlined
          @click="saveDialogVisible = false"
        />
        <Button
          label="Save"
          icon="pi pi-check"
          :loading="saving"
          :disabled="!saveName.trim()"
          @click="confirmSave"
        />
      </template>
    </Dialog>
  </div>
</template>

<style scoped>
.filtering-view {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.filtering-run-scope {
  font-size: 0.9rem;
  color: #495057;
  background: #f1f3f5;
  border-radius: 6px;
  padding: 0.6rem 0.9rem;
}

.filtering-presets {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding: 0.6rem 0.9rem;
  border: 1px solid #dee2e6;
  border-left: 4px solid #3b82f6;
  border-radius: 6px;
}

.filtering-presets label {
  font-weight: 600;
  color: #495057;
}

.filtering-presets__select {
  min-width: 18rem;
}

/* Both preset messages are parenthetical hints rather than a chosen value. */
.filtering-presets__select :deep(.p-select-label.p-placeholder) {
  font-style: italic;
}

.filtering-saved__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 0.75rem;
}

.filtering-saved__header h3 {
  margin: 0;
  font-size: 1.1rem;
  color: #495057;
}

.save-field {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.save-input {
  width: 100%;
}

.filtering-run-scope__names {
  color: #6c757d;
}
</style>
