// @ts-check
const { test, expect } = require('@playwright/test');

// Saved Sets are restorable selection state, and the Filtering tab has Saved Filters.
// Both live server-side (global, in the database), so every object this spec creates
// carries PREFIX and is deleted again, including leftovers from an aborted earlier run.
// Like design-bundle.spec.js this expects the example runs to be ingested already.
const PREFIX = 'e2e-pw-';
const RUN_TAG = Date.now().toString(36);
const NAME_A = `${PREFIX}set-a-${RUN_TAG}`;
const NAME_B = `${PREFIX}set-b-${RUN_TAG}`;
const NAME_UNION = `${PREFIX}set-union-${RUN_TAG}`;
const NAME_RESTORED = `${PREFIX}set-restored-${RUN_TAG}`;
const FILTER_NAME = `${PREFIX}filter-${RUN_TAG}`;
const FILTER_RENAMED = `${PREFIX}filter-renamed-${RUN_TAG}`;

/** Delete every saved set and filter this spec (or an aborted earlier run of it) created. */
async function purge(request) {
    for (const [path, key] of [
        ['/api/saved-sets', 'saved_sets'],
        ['/api/saved-filters', 'saved_filters'],
    ]) {
        const res = await request.get(path);
        if (!res.ok()) continue;
        const items = (await res.json())[key] ?? [];
        for (const item of items) {
            if (item.name.startsWith(PREFIX)) await request.delete(`${path}/${item.id}`);
        }
    }
}

/** Saved set by name, via the API, so assertions do not depend on table pagination. */
async function savedSetByName(request, name) {
    const res = await request.get('/api/saved-sets');
    const found = ((await res.json()).saved_sets ?? []).find((s) => s.name === name);
    expect(found, `saved set "${name}" exists`).toBeTruthy();
    return found;
}

/** Member keys of a saved set, sorted, as "run_id|design_id|source_path". */
async function memberKeys(request, name) {
    const set = await savedSetByName(request, name);
    const res = await request.get(`/api/saved-sets/${set.id}/designs`);
    const { designs } = await res.json();
    return designs.map((d) => `${d.run_id}|${d.design_id}|${d.source_path ?? ''}`).sort();
}

// .first() because several toasts can be stacked at once, not because one is duplicated:
// <Toast/> is mounted once, in App.vue.
function toast(page, text) {
    return page.locator('.p-toast-message', { hasText: text }).first();
}

async function openTab(page, name) {
    await page.getByRole('tab', { name, exact: true }).click();
    return page.locator('[role="tabpanel"]:visible');
}

/** Rows of the Designs table, once the table has loaded. */
async function designRows(page) {
    const panel = await openTab(page, 'Designs');
    const rows = panel.locator('.p-datatable-tbody tr');
    await expect(rows.first()).toBeVisible({ timeout: 60000 });
    return rows;
}

/**
 * Names of the first `n` ingested runs that actually have designs.
 *
 * Picking runs by table position does not work: the example data includes runs with zero
 * designs (a BindCraft campaign that accepted nothing, for one), and selecting one of those
 * leaves the Designs table on its empty state forever. Stops as soon as it has `n`, so it
 * never pulls the whole design list of a large run.
 */
async function runsWithDesigns(request, n) {
    const runs = (await (await request.get('/api/runs')).json()).runs ?? [];
    const names = [];
    for (const run of runs) {
        const res = await request.get(`/api/designs?run_ids=${run.run_id}`);
        if (!res.ok()) continue;
        if ((((await res.json()).designs) ?? []).length === 0) continue;
        names.push((run.metadata && run.metadata.name) || run.path);
        if (names.length === n) break;
    }
    expect(names.length, `at least ${n} ingested run(s) have designs`).toBe(n);
    return names;
}

/** Tick the Select Runs checkbox of the named run, and nothing else. */
async function selectOnlyRun(page, name) {
    const panel = await openTab(page, 'Select Runs');
    const row = panel.locator('tbody tr', { hasText: name });
    await expect(row, `run "${name}" is listed on Select Runs`).toHaveCount(1, { timeout: 60000 });
    await row.locator('input[type="checkbox"]').first().check();
}

/** Tick the first n design rows; return their normalised text. */
async function tickFirstDesigns(rows, n) {
    const texts = [];
    for (let i = 0; i < n; i++) {
        await rows.nth(i).locator('input[type="checkbox"]').first().check();
        texts.push((await rows.nth(i).innerText()).replace(/\s+/g, ' ').trim());
    }
    return texts;
}

/** Normalised text of the currently ticked rows on the visible page. */
async function tickedRowTexts(rows) {
    const checked = rows.filter({ has: rows.page().locator('input[type="checkbox"]:checked') });
    const all = await checked.allInnerTexts();
    return all.map((t) => t.replace(/\s+/g, ' ').trim());
}

/** Designs tab: Save selection as Set through the Vue dialog. */
async function saveSelectionAsSet(page, name) {
    let nativeDialogs = 0;
    const onDialog = (d) => {
        nativeDialogs++;
        d.dismiss();
    };
    page.on('dialog', onDialog);
    await openTab(page, 'Designs');
    await page.getByRole('button', { name: 'Save selection as Set' }).click();
    const dialog = page.getByRole('dialog', { name: 'Save selection as Saved Set' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('textbox', { name: 'Name' }).fill(name);
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toBeHidden({ timeout: 30000 });
    await expect(toast(page, 'Saved Set created')).toBeVisible();
    page.off('dialog', onDialog);
    expect(nativeDialogs, 'the name is asked for in a Vue dialog, not window.prompt').toBe(0);
}

/** Saved Sets tab row for a set name. */
async function savedSetRow(page, name) {
    const panel = await openTab(page, 'Saved Sets');
    const row = panel.locator('tbody tr', { hasText: name });
    await expect(row).toHaveCount(1, { timeout: 30000 });
    return row;
}

/**
 * Accept a destructive action's confirmation. These are PrimeVue ConfirmDialogs rather than
 * window.confirm, so a page.on('dialog') handler would never fire.
 */
async function acceptConfirm(page, header, acceptLabel) {
    // PrimeVue's ConfirmDialog is an alertdialog, not a plain dialog.
    const dialog = page.getByRole('alertdialog', { name: header });
    await expect(dialog).toBeVisible({ timeout: 30000 });
    await dialog.getByRole('button', { name: acceptLabel, exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 30000 });
}

/** Click one of a Saved Sets / Saved Filters row's icon buttons, found by its icon class. */
function rowAction(row, icon) {
    return row.locator(`button:has(.${icon.replace(/ /g, '.')})`);
}

test.describe('Saved Sets and Saved Filters', () => {
    test.describe.configure({ mode: 'serial' });
    test.setTimeout(120000);

    /** Two runs that have designs, resolved once and shared by the serial tests below. */
    let runA = '';
    let runB = '';

    test.beforeAll(async ({ request }) => {
        await purge(request);
        [runA, runB] = await runsWithDesigns(request, 2);
    });
    test.afterAll(async ({ request }) => purge(request));

    let rowsOfA = /** @type {string[]} */ ([]);
    let rowsOfB = /** @type {string[]} */ ([]);

    test('Save selection as Set uses a Vue dialog and the set appears on the Saved Sets tab', async ({ page }) => {
        await page.goto('/');

        await selectOnlyRun(page, runA);
        rowsOfA = await tickFirstDesigns(await designRows(page), 2);
        await saveSelectionAsSet(page, NAME_A);

        // Second set from a different run, from a clean selection: the persisted UI state
        // would otherwise keep run 0 and its ticked rows across the reload.
        await page.evaluate(async () => {
            const dbs = (await indexedDB.databases?.()) ?? [];
            await Promise.all(
                dbs.map(
                    (d) =>
                        new Promise((resolve) => {
                            const req = indexedDB.deleteDatabase(d.name);
                            req.onsuccess = req.onerror = req.onblocked = () => resolve(undefined);
                        })
                )
            );
            localStorage.clear();
        });
        await page.reload();
        await selectOnlyRun(page, runB);
        rowsOfB = await tickFirstDesigns(await designRows(page), 2);
        await saveSelectionAsSet(page, NAME_B);

        // Select Runs no longer lists saved sets; the Saved Sets tab does.
        const selectRuns = await openTab(page, 'Select Runs');
        await expect(selectRuns).not.toContainText(NAME_A);
        await savedSetRow(page, NAME_A);
        await savedSetRow(page, NAME_B);

        const keysA = await memberKeys(page.request, NAME_A);
        const keysB = await memberKeys(page.request, NAME_B);
        expect(keysA.length).toBe(2);
        expect(keysB.length).toBe(2);
        expect(keysA.filter((k) => keysB.includes(k))).toEqual([]);
    });

    test('Restore selects the set\'s run and ticks exactly its designs; the funnel is disabled', async ({ page }) => {
        await page.goto('/');
        const row = await savedSetRow(page, NAME_A);

        // Saved from a hand-picked selection: no filter recipe to load.
        await expect(rowAction(row, 'pi-filter')).toBeDisabled();

        await rowAction(row, 'pi-replay').click();
        await expect(toast(page, 'Selection restored')).toBeVisible({ timeout: 30000 });
        await expect(toast(page, '2 design(s) selected across 1 run(s)')).toBeVisible();

        const rows = await designRows(page);
        await expect.poll(async () => (await tickedRowTexts(rows)).sort()).toEqual([...rowsOfA].sort());

        // Re-saving the restored selection reproduces the set's members exactly.
        await saveSelectionAsSet(page, NAME_RESTORED);
        expect(await memberKeys(page.request, NAME_RESTORED)).toEqual(await memberKeys(page.request, NAME_A));
    });

    test('Add to current selection unions a second set instead of replacing', async ({ page }) => {
        await page.goto('/');
        await (await savedSetRow(page, NAME_A)).locator('button:has(.pi-replay)').click();
        await expect(toast(page, 'Selection restored')).toBeVisible({ timeout: 30000 });

        await rowAction(await savedSetRow(page, NAME_B), 'pi-plus-circle').click();
        await expect(toast(page, 'Added to selection')).toBeVisible({ timeout: 30000 });
        await expect(toast(page, '4 design(s) selected across 2 run(s)')).toBeVisible();

        await designRows(page);
        await saveSelectionAsSet(page, NAME_UNION);
        const expected = [...(await memberKeys(page.request, NAME_A)), ...(await memberKeys(page.request, NAME_B))].sort();
        expect(await memberKeys(page.request, NAME_UNION)).toEqual(expected);
    });

    test('Restore replaces the selection rather than adding to it', async ({ page }) => {
        await page.goto('/');
        await rowAction(await savedSetRow(page, NAME_UNION), 'pi-replay').click();
        await expect(toast(page, '4 design(s) selected across 2 run(s)')).toBeVisible({ timeout: 30000 });

        await rowAction(await savedSetRow(page, NAME_B), 'pi-replay').click();
        await expect(toast(page, '2 design(s) selected across 1 run(s)')).toBeVisible({ timeout: 30000 });

        const rows = await designRows(page);
        await expect.poll(async () => (await tickedRowTexts(rows)).sort()).toEqual([...rowsOfB].sort());
    });

    test('a Saved Set can be deleted from the Saved Sets tab', async ({ page }) => {
        await page.goto('/');
        const row = await savedSetRow(page, NAME_UNION);
        await rowAction(row, 'pi-trash').click();
        await acceptConfirm(page, 'Delete saved set', 'Delete');
        await expect(page.locator('[role="tabpanel"]:visible tbody tr', { hasText: NAME_UNION })).toHaveCount(0, {
            timeout: 30000,
        });
        const res = await page.request.get('/api/saved-sets');
        expect(((await res.json()).saved_sets ?? []).some((s) => s.name === NAME_UNION)).toBe(false);
    });

    test('Saved Filters: create, apply, rename, favourite into Presets, delete', async ({ page }) => {
        await page.goto('/');
        await selectOnlyRun(page, runA);

        // A recipe worth saving: one filter row, switched off so it is distinguishable
        // from the default after Apply.
        const filtering = await openTab(page, 'Filtering');
        await filtering.getByRole('button', { name: 'Add filter' }).click();
        const toggle = filtering.getByLabel('Enable filter').first();
        await expect(toggle).toBeVisible({ timeout: 30000 });
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-checked', 'false');

        // Create
        await filtering.getByRole('button', { name: 'Save filters' }).click();
        const saveDialog = page.getByRole('dialog', { name: 'Save filters' });
        await saveDialog.getByRole('textbox', { name: 'Name' }).fill(FILTER_NAME);
        await saveDialog.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(saveDialog).toBeHidden({ timeout: 30000 });
        const row = filtering.locator('tbody tr', { hasText: FILTER_NAME });
        await expect(row).toHaveCount(1);

        // Apply: remove the filter, then load the saved recipe back.
        await filtering.getByLabel('Remove filter').first().click();
        await expect(filtering.getByLabel('Enable filter')).toHaveCount(0);
        await rowAction(row, 'pi-filter').click();
        await expect(toast(page, 'Filter applied')).toBeVisible();
        await expect(filtering.getByLabel('Enable filter').first()).toHaveAttribute('aria-checked', 'false');

        // Not a favourite yet, so it is not offered as a preset.
        const presets = filtering.locator('#filter-preset-select');
        await expect(presets).toHaveAttribute('aria-disabled', 'true');

        // Rename
        await rowAction(row, 'pi-pencil').click();
        const renameDialog = page.getByRole('dialog', { name: 'Rename saved filter' });
        await renameDialog.getByRole('textbox', { name: 'Name' }).fill(FILTER_RENAMED);
        await renameDialog.getByRole('button', { name: 'Rename' }).click();
        await expect(renameDialog).toBeHidden({ timeout: 30000 });
        const renamed = filtering.locator('tbody tr', { hasText: FILTER_RENAMED });
        await expect(renamed).toHaveCount(1);
        await expect(filtering.locator('tbody tr', { hasText: FILTER_NAME + ' ' })).toHaveCount(0);

        // Favourite: it becomes a preset, and choosing the preset loads the recipe.
        await rowAction(renamed, 'pi-star').click();
        await expect(rowAction(renamed, 'pi-star-fill').first()).toBeVisible({ timeout: 30000 });
        await expect(presets).not.toHaveAttribute('aria-disabled', 'true');
        await filtering.getByLabel('Remove filter').first().click();
        await expect(filtering.getByLabel('Enable filter')).toHaveCount(0);
        await presets.click();
        await page.getByRole('option', { name: FILTER_RENAMED }).click();
        await expect(filtering.getByLabel('Enable filter').first()).toHaveAttribute('aria-checked', 'false');

        // Survives a reload: it is stored server-side, not in the page.
        await page.reload();
        const afterReload = await openTab(page, 'Filtering');
        await expect(afterReload.locator('tbody tr', { hasText: FILTER_RENAMED })).toHaveCount(1, { timeout: 30000 });

        // Delete
        await rowAction(afterReload.locator('tbody tr', { hasText: FILTER_RENAMED }), 'pi-trash').click();
        await acceptConfirm(page, 'Delete saved filter', 'Delete');
        await expect(afterReload.locator('tbody tr', { hasText: FILTER_RENAMED })).toHaveCount(0, { timeout: 30000 });
        const res = await page.request.get('/api/saved-filters');
        expect(((await res.json()).saved_filters ?? []).some((f) => f.name.startsWith(PREFIX))).toBe(false);
    });
});
