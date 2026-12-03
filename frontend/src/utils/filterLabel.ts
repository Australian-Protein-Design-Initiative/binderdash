// Mirrors the backend FilterSpec operator set (see FilterSetBuilder.vue) — kept as
// concise symbols/words for compact filter labels, shared by FilterChainSummary.vue.
const OPERATOR_SYMBOLS: Record<string, string> = {
    '<': '<',
    '<=': '≤',
    '>': '>',
    '>=': '≥',
    contains: 'contains',
    not_contains: 'not contains',
    starts_with: 'starts with',
    ends_with: 'ends with',
    equals: '=',
    not_equals: '≠',
    regex: 'matches',
    is_empty: 'is empty',
    is_not_empty: 'is not empty'
}

export interface FilterLabelParts {
    column: string
    operator: string
    threshold: number | null
    text_value: string | null
    /**
     * Target-contact stages arrive with a rendered description from the backend (their
     * `column` is an internal `__tc_*` name that means nothing to a reader), so it wins
     * over the operator/threshold formatting below.
     */
    label?: string
}

export function columnDisplayName(column: string): string {
    if (column === 'good') return 'Good'
    if (column === 'tag') return 'Tag'
    return column
}

export function formatFilterLabel(item: FilterLabelParts): string {
    if (item.label) return item.label
    if (item.column === 'good') {
        if (item.operator === 'equals' && item.text_value === 'true') return 'good'
        if (item.operator === 'equals' && item.text_value === 'false') return 'bad'
        if (item.operator === 'is_empty') return 'unrated'
    }
    const opLabel = OPERATOR_SYMBOLS[item.operator] ?? item.operator
    const column = columnDisplayName(item.column)
    if (item.operator === 'is_empty' || item.operator === 'is_not_empty') {
        return `${column} ${opLabel}`
    }
    if (item.text_value != null && item.text_value !== '') {
        return `${column} ${opLabel} "${item.text_value}"`
    }
    if (item.threshold != null) {
        return `${column} ${opLabel} ${item.threshold}`
    }
    return `${column} ${opLabel}`
}

/** Diversity-selection chain items use their own label (no threshold/operator symbol lookup). */
export function formatDiversityLabel(budget: number, alpha: number): string {
    return `Diversity: budget=${budget}, α=${alpha}`
}

export interface RecipeSummaryItem {
    label: string
    kind: 'filter' | 'target_contact' | 'mpnn' | 'ranking' | 'diversity'
    enabled: boolean
}

/**
 * Describe a *stored* recipe (a Saved Filter's `params`, or a Saved Set's `filter_params`)
 * as chain items, for the same at-a-glance read FilterChainSummary gives the live builder.
 *
 * Deliberately has no per-stage `remaining` count: those come from a preview run against a
 * specific set of runs, and a stored recipe has no run scope. Order matches the order the
 * backend applies the stages in (hard filters, target contacts, MPNN collapse, diversity).
 */
export function summarizeRecipe(params: Record<string, unknown> | null | undefined): RecipeSummaryItem[] {
    if (!params || typeof params !== 'object') return []
    const items: RecipeSummaryItem[] = []
    // A stored row carries `enabled` only when the user had switched it off; absent means on.
    const isEnabled = (row: { enabled?: boolean }) => row.enabled !== false

    for (const f of (params.filters as (FilterLabelParts & { enabled?: boolean })[] | undefined) ?? []) {
        items.push({ label: formatFilterLabel(f), kind: 'filter', enabled: isEnabled(f) })
    }

    type StoredContactGroup = {
        label?: string | null
        filters?: {
            residues?: string[]
            operator?: string
            value?: number
            enabled?: boolean
        }[]
    }
    for (const group of (params.target_contact_groups as StoredContactGroup[] | undefined) ?? []) {
        for (const f of group.filters ?? []) {
            const residues = f.residues ?? []
            const op = OPERATOR_SYMBOLS[f.operator ?? ''] ?? f.operator ?? ''
            items.push({
                label: `${group.label || 'Contacts'} (${residues.length} res) ${op} ${f.value ?? ''}`.trim(),
                kind: 'target_contact',
                // A contact filter with no residues selected is inert, as in filterChain.
                enabled: isEnabled(f) && residues.length > 0
            })
        }
    }

    const metrics = ((params.metrics as { enabled?: boolean }[] | undefined) ?? []).filter(isEnabled)
    if (metrics.length > 0) {
        const mode = params.ranking_mode === 'simple' ? 'simple' : 'worst-rank'
        items.push({
            label: `Rank: ${metrics.length} metric${metrics.length === 1 ? '' : 's'} (${mode})`,
            kind: 'ranking',
            enabled: true
        })
    }

    if (params.best_mpnn_only === true) {
        items.push({ label: 'Best MPNN variant', kind: 'mpnn', enabled: true })
    }

    // Recipes saved before apply_diversity existed always ran diversity, matching loadRecipe.
    if (params.apply_diversity !== false) {
        items.push({
            label: formatDiversityLabel(
                typeof params.budget === 'number' ? params.budget : 24,
                typeof params.alpha === 'number' ? params.alpha : 0
            ),
            kind: 'diversity',
            enabled: true
        })
    }

    return items
}
