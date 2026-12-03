// Header search: keep the rows whose space name contains the query. A matching
// worktree also keeps its main checkout above it, so a tree row never appears
// without the repository it belongs to.

/**
 * Filter spaces-list rows by name.
 * @param {Array<{ w: { name: string }, tree: string | null }>} rows rows in display order, worktrees right after their main checkout
 * @param {string} query what the header search holds
 * @returns {Array<object>} the matching rows, plus main checkouts kept as worktree context
 */
export function matchingSpaces(rows, query) {
  const q = query.trim().toLocaleLowerCase();
  if (!q) return rows;
  const shown = [];
  let parent = null;
  for (const r of rows) {
    if (!r.tree) parent = r;
    if (!r.w.name.toLocaleLowerCase().includes(q)) continue;
    if (r.tree && parent && !shown.includes(parent)) shown.push(parent);
    shown.push(r);
  }
  return shown;
}
