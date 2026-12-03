/**
 * Designs Store
 * Manages design data, filtering, and selection
 */

import { defineStore } from 'pinia'
import { ref, shallowRef, computed, watch, nextTick } from 'vue'
import type { DataTableSortMeta } from 'primevue/datatable'
import { localeComparator, resolveFieldData, sort } from '@primeuix/utils/object'
import { designsApi } from '../webapi'
import { PERSISTENCE_KEYS } from '../persistence/keys'
import { kvGet, kvSet } from '../persistence/store'
import type { Design, ColumnConfig, StructureInfo } from '../types/store'
import { buildDesignKey } from '../utils/designKey'
import { useFilteringStore } from './filtering'
import {
    scoreColumnConfigsForTable,
    DESIGN_BUILD_COLUMN_STATIC_KEYS,
    METHOD_BEST_SCORE,
    getStructureFilenameFromDesign,
    designHasStructureFile,
    defaultVisibleScoreColumnFields,
    BINDERDASH_RANKING_FIELD,
    BINDERDASH_RANKING_HEADER,
} from '../config/pipelineDisplay'

/** Cap rows scanned when inferring dynamic table columns (full data still loaded). */
const COLUMN_INFER_SAMPLE_SIZE = 400

/** Stable unique row id for PrimeVue DataTable selection (not from pipeline data). */
function designRowKey(design: Design, index: number): string {
    const sp = (design as Record<string, unknown>).source_path
    const spStr = sp != null && String(sp).trim() ? String(sp).trim() : ''
    const rid = String(design.run_id ?? '')
    const did = String(design.design_id ?? `row_${index}`)
    return spStr ? `${rid}\x1f${did}\x1f${spStr}` : `${rid}\x1f${did}`
}

function designBinderKey(d: Design): string {
    return d.binderRowKey ?? `${d.run_id}\x1f${d.design_id}`
}

/** Assign binderRowKey on each row so DataTable selection stays unique per design. */
function withRowKeys(rows: Design[]): Design[] {
    const seen = new Map<string, number>()
    return rows.map((d, index) => {
        let key = designRowKey(d, index)
        const n = seen.get(key) ?? 0
        seen.set(key, n + 1)
        if (n > 0) {
            key = `${key}\x1f${n}`
        }
        return { ...d, binderRowKey: key }
    })
}

function sampleDesignsForColumnInference(designs: Design[]): Design[] {
    if (designs.length <= COLUMN_INFER_SAMPLE_SIZE) return designs
    const out = designs.slice(0, COLUMN_INFER_SAMPLE_SIZE)
    const last = designs[designs.length - 1]
    if (last && out[out.length - 1] !== last) out.push(last)
    return out
}

export const useDesignsStore = defineStore('designs', () => {
    // State — shallowRef: large run tables are replaced wholesale, not deep-mutated.
    const designs = shallowRef<Design[]>([])
    /** Designs grouped by run_id (mirrors `designs` after each load/patch). */
    const designsByRun = ref<Map<string, Design[]>>(new Map())
    /** All filtered rows selected (O(1) select-all); use excludedKeys for unchecked rows. */
    const selectAllFiltered = ref(false)
    const excludedKeys = ref<Set<string>>(new Set())
    const includedKeys = ref<Set<string>>(new Set())
    const pendingSelectAllFiltered = ref(false)
    const selectedRunIds = ref<string[]>([]) // Track selected run IDs for filtering
    /** Sorted join of run ids last successfully loaded into `designs`. */
    const loadedRunIdsSignature = ref<string>('')
    let fetchSeq = 0
    let selectionDebounceTimer: ReturnType<typeof setTimeout> | null = null
    const SELECTION_DEBOUNCE_MS = 200

    function runIdsSignature(runIds: string[]): string {
        return [...runIds].sort().join('|')
    }

    function rebuildDesignsByRun(rows: Design[]): void {
        const m = new Map<string, Design[]>()
        for (const d of rows) {
            const rid = String(d.run_id)
            const arr = m.get(rid) ?? []
            arr.push(d)
            m.set(rid, arr)
        }
        designsByRun.value = m
    }
    const pendingSelectedDesignKeys = ref<Array<{ run_id: string; design_id: string }>>([])
    const pendingCurrentNavDesignId = ref<string | null>(null)
    const designsPersistenceHydrated = ref(false)
    const bestMpnnOnly = ref(false)

    const columns = ref<ColumnConfig[]>([])
    const visibleColumns = ref<string[]>(['design_id', 'project_id', 'run_name', 'method', 'Length'])
    const loading = ref(false)
    const currentNavDesignId = ref<string | null>(null)
    /** Mirrors DataTable `multiSortMeta` (`sortMode="multiple"`). */
    const tableMultiSortMeta = ref<DataTableSortMeta[]>([])
    /** Mirrors DataTable paginator `first` (row offset). */
    const tableFirst = ref(0)
    /**
     * Bumped whenever ranking is applied so the Designs table drops a dragged
     * column order and puts Ranking back in the first position.
     */
    const tableColumnOrderEpoch = ref(0)

    const binderdashRankingColumn = (): ColumnConfig => ({
        field: BINDERDASH_RANKING_FIELD,
        header: BINDERDASH_RANKING_HEADER,
        sortable: true,
        filter: true,
        filterType: 'numeric',
        showFilterMenu: false,
        style: 'min-width: 110px',
    })

    const insertBinderdashRankingColumn = (cols: ColumnConfig[]): ColumnConfig[] => {
        const without = cols.filter((c) => c.field !== BINDERDASH_RANKING_FIELD)
        return [binderdashRankingColumn(), ...without]
    }

    function buildColumnsFromData(allDesigns: Design[]): ColumnConfig[] {
        if (!allDesigns || allDesigns.length === 0) return []
        const designs = sampleDesignsForColumnInference(allDesigns)

        const baseColumns: ColumnConfig[] = [
            { field: 'design_id', header: 'Design ID', sortable: true, filter: true, filterType: 'text', showFilterMenu: false, style: 'min-width: 150px' },
            { field: 'project_id', header: 'Project ID', sortable: true, filter: true, filterType: 'text', showFilterMenu: false, style: 'min-width: 120px' },
            { field: 'run_name', header: 'Run Name', sortable: true, filter: true, filterType: 'text', showFilterMenu: false, style: 'min-width: 120px' },
            { field: 'method', header: 'Method', sortable: true, filter: true, filterType: 'text', showFilterMenu: false, style: 'min-width: 100px' }
        ]

        if (designs.some(d => Object.prototype.hasOwnProperty.call(d, 'good'))) {
            baseColumns.push({
                field: 'good',
                header: 'Good',
                sortable: true,
                filter: true,
                filterType: 'boolean',
                showFilterMenu: false,
                style: 'min-width: 90px'
            })
        }

        if (designs.some(d => Object.prototype.hasOwnProperty.call(d, 'tag'))) {
            baseColumns.push({
                field: 'tag',
                header: 'Tag',
                sortable: true,
                filter: true,
                filterType: 'text',
                showFilterMenu: false,
                style: 'min-width: 72px'
            })
        }

        const scoreColumns: ColumnConfig[] = []
        const knownScoreFields = scoreColumnConfigsForTable()

        knownScoreFields.forEach(scoreField => {
            if (designs.some(d => scoreField.field in d && d[scoreField.field] != null)) {
                scoreColumns.push({
                    field: scoreField.field,
                    header: scoreField.header,
                    sortable: true,
                    filter: true,
                    filterType: 'numeric',
                    showFilterMenu: false,
                    style: 'min-width: 120px'
                })
            }
        })

        const metadataColumns: ColumnConfig[] = [
            { field: 'target_sequence', header: 'Target Sequence', sortable: false, filter: false, style: 'min-width: 200px' },
            { field: 'pdb_file', header: 'PDB File', sortable: false, filter: false, style: 'min-width: 200px' },
            { field: 'run_path', header: 'Run Path', sortable: false, filter: false, style: 'min-width: 200px' }
        ]

        const existingFields = DESIGN_BUILD_COLUMN_STATIC_KEYS

        const dynamicKeys = new Set<string>()
        for (const design of designs) {
            for (const key of Object.keys(design)) {
                if (!existingFields.has(key)) dynamicKeys.add(key)
            }
        }

        const otherColumns: ColumnConfig[] = []
        for (const key of dynamicKeys) {
            let sample: unknown
            for (const design of designs) {
                const v = design[key]
                if (v != null && v !== '') {
                    sample = v
                    break
                }
            }

            let filterType = 'text'
            let sortable = false
            if (sample === undefined) {
                filterType = 'text'
            } else if (typeof sample === 'boolean') {
                filterType = 'boolean'
                sortable = true
            } else if (typeof sample === 'number' && !Number.isNaN(sample)) {
                filterType = 'numeric'
                sortable = true
            } else if (sample instanceof Date) {
                filterType = 'date'
                sortable = true
            } else if (typeof sample === 'string' && sample.trim() !== '' && !Number.isNaN(Number(sample))) {
                filterType = 'numeric'
                sortable = true
            }

            otherColumns.push({
                field: key,
                header: key.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase()),
                sortable,
                filter: true,
                filterType,
                showFilterMenu: false,
                style: 'min-width: 120px'
            })
        }

        return [...baseColumns, ...scoreColumns, ...metadataColumns, ...otherColumns]
    }

    const columnsForSelectedRuns = computed((): ColumnConfig[] => {
        if (selectedRunIds.value.length === 0) return []
        const parts: Design[] = []
        for (const id of selectedRunIds.value) {
            const rows = designsByRun.value.get(id)
            if (rows?.length) parts.push(...rows)
        }
        if (parts.length === 0) return []
        const cols = buildColumnsFromData(parts)
        if (
            useFilteringStore().rankedDesigns?.size ||
            parts.some((d) => (d as Record<string, unknown>)[BINDERDASH_RANKING_FIELD] != null)
        ) {
            return insertBinderdashRankingColumn(cols)
        }
        return cols
    })

    const showBinderdashRankingColumn = () => {
        const rest = visibleColumns.value.filter((f) => f !== BINDERDASH_RANKING_FIELD)
        visibleColumns.value = [BINDERDASH_RANKING_FIELD, ...rest]
    }

    const hideBinderdashRankingColumn = () => {
        if (!visibleColumns.value.includes(BINDERDASH_RANKING_FIELD)) return
        visibleColumns.value = visibleColumns.value.filter((f) => f !== BINDERDASH_RANKING_FIELD)
    }

    watch(
        columnsForSelectedRuns,
        (cols) => {
            const allowed = new Set(cols.map(c => c.field))
            if (allowed.size === 0) return
            visibleColumns.value = visibleColumns.value.filter(f => allowed.has(f))
        },
        { deep: true }
    )

    /** Show Ranking as the first column and sort the Designs table by it (1 = best, ascending). */
    const presentBinderdashRanking = () => {
        showBinderdashRankingColumn()
        tableMultiSortMeta.value = [{ field: BINDERDASH_RANKING_FIELD, order: 1 }]
        tableFirst.value = 0
        tableColumnOrderEpoch.value += 1
    }

    const dismissBinderdashRanking = () => {
        hideBinderdashRankingColumn()
        if (tableMultiSortMeta.value.some((m) => m.field === BINDERDASH_RANKING_FIELD)) {
            tableMultiSortMeta.value = tableMultiSortMeta.value.filter(
                (m) => m.field !== BINDERDASH_RANKING_FIELD
            )
        }
    }

    const hydrateFromPersistence = async () => {
        try {
            const viewPayload = await kvGet<{
                selectedRunIds?: unknown
                selectedDesigns?: unknown
                currentNavDesignId?: unknown
            }>(PERSISTENCE_KEYS.designsViewState)
            if (viewPayload) {
                if (Array.isArray(viewPayload.selectedRunIds)) {
                    selectedRunIds.value = viewPayload.selectedRunIds
                        .map((v) => String(v))
                        .filter((v) => v.length > 0)
                }
                const sel = viewPayload.selectedDesigns
                if (sel && typeof sel === 'object' && (sel as { allFiltered?: boolean }).allFiltered) {
                    pendingSelectAllFiltered.value = true
                } else if (Array.isArray(sel)) {
                    pendingSelectedDesignKeys.value = sel
                        .map((row) => {
                            const runId = (row as any)?.run_id
                            const designId = (row as any)?.design_id
                            if (runId == null || designId == null) return null
                            return { run_id: String(runId), design_id: String(designId) }
                        })
                        .filter((row): row is { run_id: string; design_id: string } => row !== null)
                } else if (
                    sel &&
                    typeof sel === 'object' &&
                    Array.isArray((sel as { designs?: unknown }).designs)
                ) {
                    pendingSelectedDesignKeys.value = (sel as { designs: unknown[] }).designs
                        .map((row) => {
                            const runId = (row as any)?.run_id
                            const designId = (row as any)?.design_id
                            if (runId == null || designId == null) return null
                            return { run_id: String(runId), design_id: String(designId) }
                        })
                        .filter((row): row is { run_id: string; design_id: string } => row !== null)
                }
                if (viewPayload.currentNavDesignId != null && viewPayload.currentNavDesignId !== '') {
                    pendingCurrentNavDesignId.value = String(viewPayload.currentNavDesignId)
                }
            }
        } catch (e) {
            console.warn('Failed to hydrate designs persistence from IndexedDB', e)
        } finally {
            designsPersistenceHydrated.value = true
        }
    }

    // Getters — `designs` holds only rows for the current selected runs after fetch.
    // Hard filtering (column/operator/threshold rules) now lives entirely on the
    // backend filtering engine (see plan §7A). Hard filters narrow first, then
    // best-MPNN-per-backbone when that option is on, then the diverse subset when
    // diversity selection has been applied. The legacy client-side custom-filter
    // system has been removed; see the Filtering tab.
    const filteredDesigns = computed(() => {
        let filtered = designs.value

        // Apply backend-driven hard filters + (if enabled) diversity selection from the
        // Filtering tab (see plan §7A) — null means no active filter (show everything);
        // otherwise keep only designs whose key is in the passing set. Lazily looked up
        // to avoid a circular store-init dependency (filteringStore.activeRunIds reads
        // this store).
        const filteringStore = useFilteringStore()
        // Hard filters first. Diversity selection is applied after MPNN collapse so the
        // table matches the cascade: filters → best MPNN variant → diverse subset.
        const hardKeys = filteringStore.passingDesignKeys
        if (hardKeys) {
            filtered = filtered.filter(design => hardKeys.has(buildDesignKey(design)))
        }

        // Filter by selected run IDs (defensive; payload is usually already scoped).
        if (selectedRunIds.value.length > 0) {
            const idSet = new Set(selectedRunIds.value.map(String))
            filtered = filtered.filter(design => idSet.has(String(design.run_id)))
        } else {
            filtered = []
        }

        // Best-MPNN collapse lives in the Diversity Selection panel and runs before
        // diversity selection. The checkbox is disabled while that section is off, but
        // the preference is kept so turning diversity back on restores it.
        if (bestMpnnOnly.value && filteringStore.diversityEnabled) {
            filtered = _filterBestMpnnDesigns(filtered)
        }

        const diverseKeys = filteringStore.diverseDesignKeys
        if (
            filteringStore.diversityEnabled &&
            !filteringStore.diversityDirty &&
            diverseKeys
        ) {
            filtered = filtered.filter(design => diverseKeys.has(buildDesignKey(design)))
        }

        // Attach binderdash_ranking (1 = best) from Apply Ranking / Apply Diversity.
        // Written under our own field so it cannot overwrite a pipeline quality_score.
        const rankedDesigns = filteringStore.rankedDesigns
        if (rankedDesigns) {
            filtered = filtered.map(design => {
                const info = rankedDesigns.get(buildDesignKey(design))
                if (!info || info.final_rank == null) return design
                return { ...design, [BINDERDASH_RANKING_FIELD]: info.final_rank }
            })
        }

        return filtered
    })

    const clearDesignSelection = () => {
        selectAllFiltered.value = false
        excludedKeys.value = new Set()
        includedKeys.value = new Set()
    }

    const resolveSelectedDesigns = (): Design[] => {
        const rows = filteredDesigns.value
        if (selectAllFiltered.value) {
            if (excludedKeys.value.size === 0) return rows
            return rows.filter((d) => !excludedKeys.value.has(designBinderKey(d)))
        }
        if (includedKeys.value.size === 0) return []
        return rows.filter((d) => includedKeys.value.has(designBinderKey(d)))
    }

    const selectedDesigns = computed(() => resolveSelectedDesigns())

    const selectedDesignCount = computed(() => {
        const total = filteredDesigns.value.length
        if (selectAllFiltered.value) return Math.max(0, total - excludedKeys.value.size)
        return includedKeys.value.size
    })

    const isDesignSelected = (design: Design): boolean => {
        const key = designBinderKey(design)
        if (selectAllFiltered.value) return !excludedKeys.value.has(key)
        return includedKeys.value.has(key)
    }

    const toggleDesignSelected = (design: Design, checked: boolean) => {
        const key = designBinderKey(design)
        if (selectAllFiltered.value) {
            const next = new Set(excludedKeys.value)
            if (checked) next.delete(key)
            else next.add(key)
            excludedKeys.value = next
        } else {
            const next = new Set(includedKeys.value)
            if (checked) next.add(key)
            else next.delete(key)
            includedKeys.value = next
        }
    }

    const toggleSelectAllFiltered = (checked: boolean) => {
        if (checked) {
            selectAllFiltered.value = true
            excludedKeys.value = new Set()
            includedKeys.value = new Set()
        } else {
            clearDesignSelection()
        }
    }

    const tableHeaderSelectionChecked = computed(
        () =>
            filteredDesigns.value.length > 0 &&
            selectedDesignCount.value === filteredDesigns.value.length
    )

    const tableHeaderSelectionIndeterminate = computed(() => {
        const count = selectedDesignCount.value
        return count > 0 && count < filteredDesigns.value.length
    })

    const setSelectionFromDesigns = (designsToSelect: Design[]) => {
        selectAllFiltered.value = false
        excludedKeys.value = new Set()
        includedKeys.value = new Set(designsToSelect.map(designBinderKey))
    }

    const restoreSelectionAfterLoad = (rows: Design[]) => {
        if (pendingSelectAllFiltered.value) {
            selectAllFiltered.value = true
            excludedKeys.value = new Set()
            includedKeys.value = new Set()
            pendingSelectAllFiltered.value = false
            return
        }
        if (pendingSelectedDesignKeys.value.length > 0) {
            const keySet = new Set(
                pendingSelectedDesignKeys.value.map((k) => `${k.run_id}::${k.design_id}`)
            )
            setSelectionFromDesigns(rows.filter((d) => keySet.has(`${d.run_id}::${d.design_id}`)))
            pendingSelectedDesignKeys.value = []
            return
        }
        if (selectAllFiltered.value) {
            return
        }
        if (includedKeys.value.size > 0) {
            const byBinder = new Map(rows.map((d) => [designBinderKey(d), d]))
            const next = new Set<string>()
            for (const key of includedKeys.value) {
                if (byBinder.has(key)) next.add(key)
            }
            includedKeys.value = next
        }
    }

    const persistViewStateToStorage = () => {
        if (!designsPersistenceHydrated.value) return
        const selectionPayload =
            selectAllFiltered.value && excludedKeys.value.size === 0
                ? { allFiltered: true as const }
                : {
                      designs: resolveSelectedDesigns().map((d) => ({
                          run_id: d.run_id,
                          design_id: d.design_id
                      }))
                  }
        void kvSet(PERSISTENCE_KEYS.designsViewState, {
            selectedRunIds: selectedRunIds.value,
            selectedDesigns: selectionPayload,
            currentNavDesignId: currentNavDesignId.value
        })
    }

    const selectedDesignKeysSignature = computed(() => {
        if (selectAllFiltered.value && excludedKeys.value.size === 0) {
            return `__all__:${filteredDesigns.value.length}`
        }
        return [...includedKeys.value].sort().join('|')
    })

    const orderedFilteredDesigns = computed(() => {
        const data = [...filteredDesigns.value]
        const meta = tableMultiSortMeta.value.filter(
            (m): m is DataTableSortMeta & { field: NonNullable<DataTableSortMeta['field']>; order: 1 | -1 } =>
                !!m.field && (m.order === 1 || m.order === -1)
        )
        if (meta.length === 0) {
            return data
        }
        // Same comparison as PrimeVue DataTable `sortMultiple` / `multisortField`
        // (nullSortOrder 1), with field values resolved once per row.
        const resolvedFieldData = new Map<Design, unknown[]>()
        for (const item of data) {
            resolvedFieldData.set(
                item,
                meta.map((m) => resolveFieldData(item, m.field))
            )
        }
        const comparer = localeComparator()
        data.sort((a, b) => {
            const valuesA = resolvedFieldData.get(a) ?? []
            const valuesB = resolvedFieldData.get(b) ?? []
            for (let i = 0; i < meta.length; i++) {
                const v1 = valuesA[i]
                const v2 = valuesB[i]
                if (v1 === v2) continue
                return sort(v1 as any, v2 as any, meta[i].order, comparer as any, 1)
            }
            return 0
        })
        return data
    })

    const extractFilename = (pdbFile: string | undefined): string => {
        if (!pdbFile) return ''
        return pdbFile.split('/').pop() || ''
    }

    const getStructureFilename = (design: Design): string => getStructureFilenameFromDesign(design)

    const hasStructureFile = (d: Design): boolean => designHasStructureFile(d)

    const totalDesigns = computed(() => designs.value.length)

    // Helper function to select the best design from a group using primary and secondary scores
    const _selectBestDesign = (designs: Design[]): Design => {
        if (designs.length === 0) return designs[0]
        if (designs.length === 1) return designs[0]

        let bestDesign = designs[0]
        let bestScore: number | null = null

        for (const design of designs) {
            const method = (design as any).method || ''
            const config = METHOD_BEST_SCORE[method]

            if (!config) {
                // Unknown method, keep the first design
                continue
            }

            // Get primary score
            const primaryScore = design[config.primary as keyof Design] as number | null
            if (primaryScore === null || primaryScore === undefined) {
                continue
            }

            // Compare with current best
            let isBetter = false
            if (bestScore === null) {
                isBetter = true
            } else if (config.higherIsBetter) {
                if (primaryScore > bestScore) {
                    isBetter = true
                } else if (primaryScore === bestScore) {
                    // Primary scores are equal, check secondary scores
                    isBetter = _compareSecondaryScores(design, bestDesign, config.secondary, true)
                }
            } else {
                if (primaryScore < bestScore) {
                    isBetter = true
                } else if (primaryScore === bestScore) {
                    // Primary scores are equal, check secondary scores
                    isBetter = _compareSecondaryScores(design, bestDesign, config.secondary, false)
                }
            }

            if (isBetter) {
                bestDesign = design
                bestScore = primaryScore
            }
        }

        return bestDesign
    }

    // Helper function to compare secondary scores when primary scores are equal
    const _compareSecondaryScores = (
        design1: Design,
        design2: Design,
        secondaryFields: string[],
        higherIsBetter: boolean
    ): boolean => {
        for (const field of secondaryFields) {
            const score1 = design1[field as keyof Design] as number | null
            const score2 = design2[field as keyof Design] as number | null

            // Skip if either score is null/undefined
            if (score1 === null || score1 === undefined || score2 === null || score2 === undefined) {
                continue
            }

            // Compare scores
            if (higherIsBetter) {
                if (score1 > score2) return true
                if (score1 < score2) return false
            } else {
                if (score1 < score2) return true
                if (score1 > score2) return false
            }
        }

        // If all secondary scores are equal or missing, return false (keep current best)
        return false
    }

    // Helper function to filter best MPNN designs
    const _filterBestMpnnDesigns = (designs: Design[]): Design[] => {
        if (!designs || designs.length === 0) return designs

        // Group designs by backbone_id
        const backboneGroups: Record<string, Design[]> = {}
        for (const design of designs) {
            const backboneId = (design as any).backbone_id
            if (!backboneId) {
                // If no backbone_id, keep the design as-is
                backboneGroups['no_backbone'] = backboneGroups['no_backbone'] || []
                backboneGroups['no_backbone'].push(design)
                continue
            }

            backboneGroups[backboneId] = backboneGroups[backboneId] || []
            backboneGroups[backboneId].push(design)
        }

        // For each backbone group, select the best design
        const filteredDesigns: Design[] = []
        for (const [backboneId, groupDesigns] of Object.entries(backboneGroups)) {
            if (backboneId === 'no_backbone') {
                // Keep all designs without backbone_id
                filteredDesigns.push(...groupDesigns)
                continue
            }

            if (groupDesigns.length === 1) {
                // Only one design for this backbone, keep it
                filteredDesigns.push(groupDesigns[0])
                continue
            }

            // Find the best design using primary and secondary scores
            const bestDesign = _selectBestDesign(groupDesigns)
            filteredDesigns.push(bestDesign)
        }

        return filteredDesigns
    }

    /**
     * Designs left after "Keep only best MPNN variant per backbone", counted on
     * selected runs that pass the hard filters — before diversity selection.
     * Null while that collapse is off or the run rows are not loaded yet, so
     * the cascade does not flash 0. Saved-set rows are left out so this stays
     * comparable with the server cascade, which only counts the selected runs.
     */
    const mpnnDedupeRemaining = computed<number | null>(() => {
        if (!bestMpnnOnly.value) return null
        const filteringStore = useFilteringStore()
        if (!filteringStore.diversityEnabled) return null
        if (loading.value) return null
        if (loadedRunIdsSignature.value !== runIdsSignature(selectedRunIds.value)) return null

        const keys = filteringStore.passingDesignKeys
        const idSet = new Set(selectedRunIds.value.map(String))
        const pool = designs.value.filter((design) => {
            if (!idSet.has(String(design.run_id))) return false
            if (keys && !keys.has(buildDesignKey(design))) return false
            return true
        })
        return _filterBestMpnnDesigns(pool).length
    })

    const designsWithPdbOrdered = (): Design[] =>
        orderedFilteredDesigns.value.filter(d => hasStructureFile(d))

    watch(orderedFilteredDesigns, () => {
        const withPdb = designsWithPdbOrdered()
        if (withPdb.length === 0) {
            currentNavDesignId.value = null
            return
        }
        if (!currentNavDesignId.value || !withPdb.some(d => d.design_id === currentNavDesignId.value)) {
            currentNavDesignId.value = withPdb[0].design_id
        }
    }, { deep: true, immediate: true })

    const currentStructure = computed((): StructureInfo | null => {
        if (selectedDesignCount.value === 0) {
            return null
        }

        const withPdb = designsWithPdbOrdered()

        if (withPdb.length === 0) {
            return null
        }

        const id = currentNavDesignId.value
        const design = id ? withPdb.find(d => d.design_id === id) : undefined
        const chosen = design ?? withPdb[0]
        const filename = getStructureFilename(chosen)
        if (!filename) {
            return null
        }

        return {
            design: chosen,
            filename,
            pdbPath: chosen.pdb_file || ''
        }
    })

    const canNavigatePrevious = computed(() => {
        if (selectedDesignCount.value === 0) return false
        const withPdb = designsWithPdbOrdered()
        if (withPdb.length === 0) return false
        const idx = withPdb.findIndex(d => d.design_id === currentNavDesignId.value)
        return idx > 0
    })

    const canNavigateNext = computed(() => {
        if (selectedDesignCount.value === 0) return false
        const withPdb = designsWithPdbOrdered()
        if (withPdb.length === 0) return false
        const idx = withPdb.findIndex(d => d.design_id === currentNavDesignId.value)
        return idx >= 0 && idx < withPdb.length - 1
    })

    const totalStructures = computed(() => {
        return designsWithPdbOrdered().length
    })

    // Actions
    const fetchDesignsForRuns = async (runIds: string[]) => {
        const seq = ++fetchSeq
        if (runIds.length === 0) {
            designs.value = []
            rebuildDesignsByRun([])
            loadedRunIdsSignature.value = ''
            clearDesignSelection()
            currentNavDesignId.value = null
            loading.value = false
            return
        }

        loading.value = true
        try {
            const hadDesigns = designs.value.length > 0
            const prevVisible = [...visibleColumns.value]
            const data = await designsApi.listDesigns(runIds)
            if (seq !== fetchSeq) return

            const rows = withRowKeys(data.designs)
            designs.value = rows
            rebuildDesignsByRun(rows)
            loadedRunIdsSignature.value = runIdsSignature(runIds)

            restoreSelectionAfterLoad(rows)

            if (pendingCurrentNavDesignId.value != null) {
                currentNavDesignId.value = pendingCurrentNavDesignId.value
                pendingCurrentNavDesignId.value = null
            }
            const withPdb = designsWithPdbOrdered()
            if (!withPdb.some((d) => d.design_id === currentNavDesignId.value)) {
                currentNavDesignId.value = withPdb[0]?.design_id ?? null
            }

            if (seq === fetchSeq) {
                loading.value = false
            }

            // Defer column metadata so the table can render rows before a large scan.
            await nextTick()
            if (seq !== fetchSeq) return

            const sample = sampleDesignsForColumnInference(rows)
            columns.value = buildColumnsFromData(rows)

            const newDefaultColumns = ['design_id', 'project_id', 'run_name', 'method']

            if (sample.some(d => Object.prototype.hasOwnProperty.call(d, 'good'))) {
                newDefaultColumns.push('good')
            }

            if (sample.some(d => 'Length' in d && d['Length'] != null)) {
                newDefaultColumns.push('Length')
            }

            const scoreColumns = defaultVisibleScoreColumnFields()
            scoreColumns.forEach(scoreCol => {
                if (sample.some(d => scoreCol in d && d[scoreCol] != null)) {
                    newDefaultColumns.push(scoreCol)
                }
            })

            const rankingActive = (useFilteringStore().rankedDesigns?.size ?? 0) > 0
            if (!hadDesigns) {
                visibleColumns.value = rankingActive
                    ? [BINDERDASH_RANKING_FIELD, ...newDefaultColumns]
                    : newDefaultColumns
            } else {
                const fieldSet = new Set(columns.value.map(c => c.field))
                if (rankingActive) fieldSet.add(BINDERDASH_RANKING_FIELD)
                visibleColumns.value = prevVisible.filter(f => fieldSet.has(f))
            }
        } catch (err) {
            console.error('Error loading designs:', err)
            throw err
        } finally {
            if (seq === fetchSeq) {
                loading.value = false
            }
        }
    }

    /** Refresh designs for the current `selectedRunIds` (e.g. after cache refresh). */
    const fetchDesigns = async () => {
        await fetchDesignsForRuns(selectedRunIds.value)
    }

    const flushSelectedRunIds = async (): Promise<void> => {
        if (selectionDebounceTimer) {
            clearTimeout(selectionDebounceTimer)
            selectionDebounceTimer = null
        }
        await fetchDesignsForRuns(selectedRunIds.value)
    }

    const ensureDesignsForCurrentSelection = async (): Promise<void> => {
        if (selectedRunIds.value.length === 0) return
        const sig = runIdsSignature(selectedRunIds.value)
        if (sig === loadedRunIdsSignature.value && designs.value.length > 0) return
        await fetchDesignsForRuns(selectedRunIds.value)
    }

    const toggleBestMpnnOnly = () => {
        bestMpnnOnly.value = !bestMpnnOnly.value
        // No need to reload designs - filtering is done in computed property
    }

    const selectDesigns = (designsToSelect: Design[]) => {
        setSelectionFromDesigns(designsToSelect)
        const withPdb = designsWithPdbOrdered()
        currentNavDesignId.value = withPdb[0]?.design_id ?? null
    }

    const toggleColumn = (field: string) => {
        const index = visibleColumns.value.indexOf(field)
        if (index > -1) {
            visibleColumns.value.splice(index, 1)
        } else {
            visibleColumns.value.push(field)
        }
    }

    const navigateStructure = (direction: 'next' | 'previous') => {
        const withPdb = designsWithPdbOrdered()
        const idx = withPdb.findIndex(d => d.design_id === currentNavDesignId.value)
        if (idx < 0) return
        if (direction === 'next' && idx < withPdb.length - 1) {
            currentNavDesignId.value = withPdb[idx + 1].design_id
        } else if (direction === 'previous' && idx > 0) {
            currentNavDesignId.value = withPdb[idx - 1].design_id
        }
    }

    const clearDesigns = async () => {
        try {
            await designsApi.clearDesigns()
            designs.value = []
            rebuildDesignsByRun([])
            loadedRunIdsSignature.value = ''
            clearDesignSelection()
            currentNavDesignId.value = null
        } catch (err) {
            console.error('Error clearing designs:', err)
            throw err
        }
    }

    const setSelectedRunIds = (runIds: string[]) => {
        const previousRunIdsSignature = runIdsSignature(selectedRunIds.value)
        const nextRunIdsSignature = runIdsSignature(runIds)
        selectedRunIds.value = runIds
        if (runIds.length === 0) {
            clearDesignSelection()
        } else if (selectAllFiltered.value) {
            excludedKeys.value = new Set(
                [...excludedKeys.value].filter((key) => {
                    const row = designs.value.find((d) => designBinderKey(d) === key)
                    return row != null && runIds.includes(String(row.run_id))
                })
            )
        } else {
            includedKeys.value = new Set(
                [...includedKeys.value].filter((key) => {
                    const row = designs.value.find((d) => designBinderKey(d) === key)
                    return row != null && runIds.includes(String(row.run_id))
                })
            )
        }

        if (
            nextRunIdsSignature === previousRunIdsSignature &&
            nextRunIdsSignature === loadedRunIdsSignature.value &&
            designs.value.length > 0
        ) {
            return
        }

        if (selectionDebounceTimer) {
            clearTimeout(selectionDebounceTimer)
            selectionDebounceTimer = null
        }

        if (runIds.length === 0) {
            void fetchDesignsForRuns([])
            return
        }

        selectionDebounceTimer = setTimeout(() => {
            selectionDebounceTimer = null
            void fetchDesignsForRuns(runIds)
        }, SELECTION_DEBOUNCE_MS)
    }

    const viewDesign = (design: Design) => {
        setSelectionFromDesigns([design])

        const withPdb = designsWithPdbOrdered()
        const index = withPdb.findIndex(d => d.design_id === design.design_id)
        if (index >= 0) {
            currentNavDesignId.value = withPdb[index].design_id
        } else if (withPdb.length > 0) {
            currentNavDesignId.value = withPdb[0].design_id
        } else {
            currentNavDesignId.value = null
        }
    }

    const patchDesignGood = async (design: Design, good: boolean | null) => {
        const sourcePath = (design as any).source_path as string | undefined
        await designsApi.patchDesignGood({
            run_id: design.run_id,
            design_id: design.design_id,
            good,
            ...(sourcePath ? { source_path: sourcePath } : {})
        })
        const sync = (d: Design): Design => {
            if (d.run_id !== design.run_id || d.design_id !== design.design_id) return d
            if (good === null) {
                const next = { ...d } as Record<string, unknown>
                delete next.good
                return next as Design
            }
            return { ...d, good }
        }
        designs.value = designs.value.map(sync)
        rebuildDesignsByRun(designs.value)

        if (!columns.value.some(c => c.field === 'good')) {
            const methodIdx = columns.value.findIndex(c => c.field === 'method')
            const goodCol: ColumnConfig = {
                field: 'good',
                header: 'Good',
                sortable: true,
                filter: true,
                filterType: 'boolean',
                showFilterMenu: false,
                style: 'min-width: 90px'
            }
            if (methodIdx >= 0) {
                columns.value.splice(methodIdx + 1, 0, goodCol)
            } else {
                columns.value.push(goodCol)
            }
        }
        if (!visibleColumns.value.includes('good')) {
            const mi = visibleColumns.value.indexOf('method')
            if (mi >= 0) {
                visibleColumns.value.splice(mi + 1, 0, 'good')
            } else {
                visibleColumns.value.push('good')
            }
        }
    }

    const ensureColumnsVisible = (fields: string[]) => {
        const allowed = new Set(columns.value.map((c) => c.field))
        for (const raw of fields) {
            const field = raw.trim()
            if (!field || !allowed.has(field)) continue
            if (!visibleColumns.value.includes(field)) {
                visibleColumns.value.push(field)
            }
        }
    }

    const ensureTagColumnVisible = () => {
        if (!columns.value.some(c => c.field === 'tag')) {
            const goodIdx = columns.value.findIndex(c => c.field === 'good')
            const methodIdx = columns.value.findIndex(c => c.field === 'method')
            const tagCol: ColumnConfig = {
                field: 'tag',
                header: 'Tag',
                sortable: true,
                filter: true,
                filterType: 'text',
                showFilterMenu: false,
                style: 'min-width: 72px'
            }
            if (goodIdx >= 0) {
                columns.value.splice(goodIdx + 1, 0, tagCol)
            } else if (methodIdx >= 0) {
                columns.value.splice(methodIdx + 1, 0, tagCol)
            } else {
                columns.value.push(tagCol)
            }
        }
        if (!visibleColumns.value.includes('tag')) {
            const gi = visibleColumns.value.indexOf('good')
            const mi = visibleColumns.value.indexOf('method')
            if (gi >= 0) {
                visibleColumns.value.splice(gi + 1, 0, 'tag')
            } else if (mi >= 0) {
                visibleColumns.value.splice(mi + 1, 0, 'tag')
            } else {
                visibleColumns.value.push('tag')
            }
        }
    }

    const patchDesignTag = async (design: Design, tag: 'N' | 'C' | null) => {
        const sourcePath = (design as any).source_path as string | undefined
        await designsApi.patchDesignTag({
            run_id: design.run_id,
            design_id: design.design_id,
            tag,
            ...(sourcePath ? { source_path: sourcePath } : {})
        })
        const sync = (d: Design): Design => {
            if (d.run_id !== design.run_id || d.design_id !== design.design_id) return d
            if (tag === null) {
                const next = { ...d } as Record<string, unknown>
                delete next.tag
                return next as Design
            }
            return { ...d, tag }
        }
        designs.value = designs.value.map(sync)
        rebuildDesignsByRun(designs.value)
        ensureTagColumnVisible()
    }

    const applyTagPlacementResult = (row: {
        run_id: string
        design_id: string
        tag?: string | null
        error?: string | null
    }) => {
        if (row.error) return
        const sync = (d: Design): Design => {
            if (String(d.run_id) !== String(row.run_id) || String(d.design_id) !== String(row.design_id)) {
                return d
            }
            if (row.tag == null || String(row.tag).trim() === '') {
                const next = { ...d } as Record<string, unknown>
                delete next.tag
                return next as Design
            }
            return { ...d, tag: row.tag }
        }
        designs.value = designs.value.map(sync)
        rebuildDesignsByRun(designs.value)
        ensureTagColumnVisible()
    }

    const getCurrentRowPosition = () => {
        if (selectedDesignCount.value === 0) return '0 / 0'

        const withPdb = designsWithPdbOrdered()

        if (withPdb.length === 0) return '0 / 0'

        const idx = withPdb.findIndex(d => d.design_id === currentNavDesignId.value)
        if (idx < 0) return '0 / 0'

        return `${idx + 1} / ${withPdb.length}`
    }

    watch([selectedRunIds, selectedDesignKeysSignature, currentNavDesignId], () => persistViewStateToStorage())

    return {
        // State
        designs,
        designsByRun,
        selectedDesigns,
        selectedDesignCount,
        selectAllFiltered,
        isDesignSelected,
        toggleDesignSelected,
        toggleSelectAllFiltered,
        tableHeaderSelectionChecked,
        tableHeaderSelectionIndeterminate,
        clearDesignSelection,
        setSelectionFromDesigns,
        resolveSelectedDesigns,
        selectedRunIds,
        bestMpnnOnly,
        columns,
        columnsForSelectedRuns,
        visibleColumns,
        loading,
        currentNavDesignId,
        tableMultiSortMeta,
        tableFirst,
        tableColumnOrderEpoch,

        // Getters
        filteredDesigns,
        mpnnDedupeRemaining,
        orderedFilteredDesigns,
        totalDesigns,
        currentStructure,
        canNavigatePrevious,
        canNavigateNext,
        totalStructures,

        // Actions
        fetchDesigns,
        fetchDesignsForRuns,
        flushSelectedRunIds,
        ensureDesignsForCurrentSelection,
        toggleBestMpnnOnly,
        selectDesigns,
        toggleColumn,
        presentBinderdashRanking,
        dismissBinderdashRanking,
        ensureColumnsVisible,
        navigateStructure,
        clearDesigns,
        setSelectedRunIds,
        viewDesign,
        getCurrentRowPosition,
        extractFilename,
        getStructureFilename,
        patchDesignGood,
        patchDesignTag,
        applyTagPlacementResult,
        hydrateFromPersistence
    }
})
