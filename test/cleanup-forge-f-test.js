/**
 * Cleanup for the Forge F3–F7 acceptance portal "forge-f-test" (packages/forge-mcp/test/acceptance-f.ts --real).
 * A now-sdk exec script (React Portal scope). It DELETES, so it is guarded:
 *
 *   - DRY_RUN = true by default: it only lists what it would delete. Read the list, then run the copy with
 *     DRY_RUN = false.
 *   - The portal must be exactly one row with slug "forge-f-test", inactive, not the default, not a template.
 *   - Every filtered field is checked with isValidField first (a bad field is silently dropped by ServiceNow and
 *     the query then matches far more rows): the script throws before anything is deleted.
 *   - Every matched row is re-checked in code (its portal really is forge-f-test) before it's counted.
 *   - Row caps per table and in total: over a cap, it throws before anything is deleted.
 *   - Run with --record-for-rollback (the default) so the run can be rolled back.
 *
 * Record fields and formatters are shared rows that LIST portals (a `portals` list, not a `portal` field), so
 * they're never deleted here.
 * Execution log rows that name the portal are left alone (their portal reference clears; the nightly trim
 * removes them). Run (dry run first):
 *   now-sdk exec --file packages/forge-mcp/test/cleanup-forge-f-test.js --reason "forge-f-test cleanup (dry run)"
 */
(function () {
    var DRY_RUN = true;
    var SLUG = 'forge-f-test';
    var PER_TABLE_MAX = 500;
    var TOTAL_MAX = 1500;
    var P = 'x_312987_portal_';

    function fail(msg) {
        throw new Error('[forge-f-test cleanup] ' + msg);
    }

    // 1. The portal: exactly one, a draft, never a default or template portal.
    var portal = new GlideRecord(P + 'portal');
    if (!portal.isValidField('slug') || !portal.isValidField('active') || !portal.isValidField('is_default'))
        fail('portal fields missing');
    portal.addQuery('slug', SLUG);
    portal.query();
    if (portal.getRowCount() !== 1) fail('expected exactly one portal "' + SLUG + '", found ' + portal.getRowCount());
    portal.next();
    var PID = portal.getUniqueValue();
    if (String(portal.getValue('slug')) !== SLUG) fail('slug re-check failed');
    if (String(portal.getValue('active')) === '1' || String(portal.getValue('active')) === 'true')
        fail('the portal is ACTIVE: refusing');
    if (String(portal.getValue('is_default')) === '1' || String(portal.getValue('is_default')) === 'true')
        fail('the portal is the default portal: refusing');
    if (portal.isValidField('is_template') && String(portal.getValue('is_template')) === 'true')
        fail('the portal is a template: refusing');

    // 2. What to delete, children before parents. path: the dot-walk from the row to its portal sys_id.
    // User criteria links (React Portal 1.80+: one table, x_312987_portal_criteria_link) name their owner by
    // owner_table + owner, so they are found through the owners below (step 2b) and deleted first.
    var plan = [
        { table: 'placement', path: 'portal' },
        { table: 'page_variant', path: 'portal' },
        { table: 'menu_item', path: 'menu.portal' },
        { table: 'menu', path: 'portal' },
        { table: 'panel', path: 'portal' },
        // View rules: rows of x_312987_portal_view_config (React Portal 1.85+; only view rules carry `portal`).
        { table: 'view_config', path: 'portal' },
        { table: 'page', path: 'portal' },
        { table: 'release_entry', path: 'release.portal' },
        { table: 'release', path: 'portal' },
    ];

    var found = [];
    var total = 0;
    for (var i = 0; i < plan.length; i++) {
        var step = plan[i];
        var name = P + step.table;
        var probe = new GlideRecord(name);
        if (!probe.isValid()) fail('table ' + name + ' does not exist');
        var first = step.path.split('.')[0];
        if (!probe.isValidField(first))
            fail(name + '.' + first + ' is not a field: refusing (the filter would be dropped)');
        var gr = new GlideRecord(name);
        gr.addQuery(step.path, PID);
        gr.query();
        var ids = [];
        while (gr.next()) {
            // Re-check the row's portal in code: never trust the query alone.
            var el = gr.getElement(step.path);
            var owner = el ? String(el.toString() || '') : '';
            if (owner !== PID)
                fail(name + ' ' + gr.getUniqueValue() + ' resolved to portal "' + owner + '", not ' + PID);
            ids.push(gr.getUniqueValue());
        }
        if (ids.length > PER_TABLE_MAX) fail(name + ': ' + ids.length + ' rows is over the cap of ' + PER_TABLE_MAX);
        total += ids.length;
        found.push({ table: name, ids: ids });
    }
    // 2b. The criteria links of the portal and of every owner found above (portal, pages, panels, variants,
    // placements, menu items, view rules), by owner_table + owner, re-checked in code.
    var LINK = P + 'criteria_link';
    var link = new GlideRecord(LINK);
    if (!link.isValid()) fail('table ' + LINK + ' does not exist (React Portal 1.80+ is needed)');
    if (!link.isValidField('owner_table') || !link.isValidField('owner'))
        fail(LINK + ' owner fields missing: refusing (the filter would be dropped)');
    var owners = {};
    owners[P + 'portal'] = [PID];
    for (var f = 0; f < found.length; f++) owners[found[f].table] = found[f].ids;
    var linkTables = ['portal', 'page', 'panel', 'page_variant', 'placement', 'menu_item', 'view_config'];
    var linkIds = [];
    for (var lt = 0; lt < linkTables.length; lt++) {
        var ownerTable = P + linkTables[lt];
        var list = owners[ownerTable] || [];
        var wanted = {};
        for (var w = 0; w < list.length; w++) wanted[list[w]] = true;
        for (var c = 0; c < list.length; c += 100) {
            var lg = new GlideRecord(LINK);
            lg.addQuery('owner_table', ownerTable);
            lg.addQuery('owner', 'IN', list.slice(c, c + 100).join(','));
            lg.query();
            while (lg.next()) {
                if (String(lg.getValue('owner_table')) !== ownerTable || !wanted[String(lg.getValue('owner'))])
                    fail(LINK + ' ' + lg.getUniqueValue() + ' does not belong to forge-f-test: refusing');
                linkIds.push(lg.getUniqueValue());
            }
        }
    }
    if (linkIds.length > PER_TABLE_MAX)
        fail(LINK + ': ' + linkIds.length + ' rows is over the cap of ' + PER_TABLE_MAX);
    total += linkIds.length;
    found.unshift({ table: LINK, ids: linkIds });
    if (total + 1 > TOTAL_MAX) fail(total + 1 + ' rows is over the total cap of ' + TOTAL_MAX);

    var lines = [
        '[forge-f-test cleanup] ' + (DRY_RUN ? 'DRY RUN: would delete' : 'deleting') + ' (portal ' + PID + ')',
    ];
    for (var j = 0; j < found.length; j++)
        if (found[j].ids.length) lines.push('  ' + found[j].table + ': ' + found[j].ids.length);
    lines.push('  ' + P + 'portal: 1 (' + SLUG + ')');
    lines.push('  total: ' + (total + 1));
    gs.info(lines.join('\n'));
    if (DRY_RUN) return lines.join('\n');

    // 3. Delete, with the portal reprocess suspended (the portal is going away).
    var session = gs.getSession();
    session.putClientData('x_312987_portal.skip_reprocess', 'true');
    var deleted = 0;
    try {
        for (var k = 0; k < found.length; k++) {
            for (var m = 0; m < found[k].ids.length; m++) {
                var row = new GlideRecord(found[k].table);
                if (!row.get(found[k].ids[m])) continue; // already gone (a cascade)
                if (row.deleteRecord()) deleted++;
            }
        }
        var p2 = new GlideRecord(P + 'portal');
        if (p2.get(PID) && String(p2.getValue('slug')) === SLUG && p2.deleteRecord()) deleted++;
    } finally {
        session.putClientData('x_312987_portal.skip_reprocess', '');
    }
    var out = '[forge-f-test cleanup] deleted ' + deleted + ' row(s) of ' + (total + 1);
    gs.info(out);
    return out;
})();
