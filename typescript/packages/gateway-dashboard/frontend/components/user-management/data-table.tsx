import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { EmptyState } from './empty-state.js';
import { Icon } from '../nav-icon.js';

export interface Column<T> {
  readonly id: string;
  readonly header: string;
  readonly cell: (row: T) => ReactNode;
  /** Present: the header sorts by this value. */
  readonly sort?: (row: T) => string | number;
  readonly numeric?: boolean;
  /** Applied to the column header and each cell. */
  readonly className?: string;
}

/** A server's keyset cursor: the table pages by asking, not by slicing. */
export interface ServerPaging {
  readonly hasNext: boolean;
  readonly hasPrevious: boolean;
  readonly onNext: () => void;
  readonly onPrevious: () => void;
}

/**
 * The list every user-management page renders: sortable headers that say
 * their order (`aria-sort`), a search over what is loaded, and either a page
 * size over the rows in hand or, with `server`, the gateway's cursor. Rows
 * `last` picks stay after the others in every order.
 */
export function DataTable<T>({
  rows,
  columns,
  rowKey,
  label,
  search,
  onRowClick,
  empty,
  server,
  filters,
  toolbar,
  last,
  loading = false,
}: {
  rows: readonly T[];
  columns: readonly Column<T>[];
  rowKey: (row: T) => string;
  /** The table's accessible name. */
  label: string;
  search?: (row: T) => string;
  onRowClick?: (row: T) => void;
  empty: ReactNode;
  server?: ServerPaging;
  /** What narrows the rows (a status choice): beside the search, on the bar's left. */
  filters?: ReactNode;
  /** What acts on the table (create, find): on the bar's right. */
  toolbar?: ReactNode;
  last?: (row: T) => boolean;
  loading?: boolean;
}) {
  const id = useId();
  const searchInput = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<{ readonly column: string; readonly ascending: boolean } | null>(null);
  const [pageSize, setPageSize] = useState(25);
  const [page, setPage] = useState(0);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matched = search === undefined || needle === '' ? [...rows] : rows.filter((row) => search(row).toLowerCase().includes(needle));
    const column = sort === null ? undefined : columns.find((candidate) => candidate.id === sort.column);
    if (column?.sort !== undefined && sort !== null) {
      const value = column.sort;
      matched.sort((left, right) => {
        const a = value(left);
        const b = value(right);
        const order = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b));
        return sort.ascending ? order : -order;
      });
    }
    return last === undefined ? matched : [...matched.filter((row) => !last(row)), ...matched.filter(last)];
  }, [rows, query, sort, columns, search, last]);
  useEffect(() => setPage(0), [query, pageSize, rows]);
  const pages = server === undefined ? Math.max(1, Math.ceil(filtered.length / pageSize)) : 1;
  const shown = server === undefined ? filtered.slice(page * pageSize, page * pageSize + pageSize) : filtered;
  const noSearchMatches = search !== undefined && query.trim() !== '' && rows.length > 0 && filtered.length === 0;
  return (
    <div className="card">
      {(search !== undefined || filters !== undefined || toolbar !== undefined) && (
        <div className="tbl-bar">
          {(search !== undefined || filters !== undefined) && (
            <div className="tbl-filters">
              {search !== undefined && (
                <input ref={searchInput} className="input" type="search" placeholder="Search" aria-label={`Search ${label}`} aria-controls={`${id}-table`} value={query} onChange={(event) => setQuery(event.target.value)} />
              )}
              {filters}
            </div>
          )}
          {toolbar !== undefined && <div className="tbl-actions">{toolbar}</div>}
        </div>
      )}
      <div className="tbl-scroll">
        <table id={`${id}-table`} className={`tbl ${loading ? 'dimmed' : ''}`} aria-label={label} aria-busy={loading} aria-describedby={shown.length === 0 ? `${id}-empty` : undefined}>
          <thead>
            <tr>
              {columns.map((column) => {
                const sorted = sort?.column === column.id ? (sort.ascending ? 'ascending' : 'descending') : undefined;
                return (
                  <th key={column.id} className={`${column.sort ? 'sortable' : ''} ${column.numeric ? 'num' : ''} ${column.className ?? ''}`} aria-sort={column.sort ? sorted ?? 'none' : undefined}>
                    {column.sort ? (
                      <button type="button" className="th-sort" onClick={() => setSort({ column: column.id, ascending: sort?.column === column.id ? !sort.ascending : true })}>
                        {column.header}
                        <span className="th-arrow" aria-hidden="true">
                          {sorted !== undefined && <Icon name={sorted === 'ascending' ? 'chevron-up' : 'chevron-down'} className="action-icon" />}
                        </span>
                      </button>
                    ) : (
                      column.header
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {shown.map((row) => (
              <tr
                key={rowKey(row)}
                className={onRowClick ? 'clickable' : undefined}
                tabIndex={onRowClick ? 0 : undefined}
                onClick={onRowClick ? () => onRowClick(row) : undefined}
                onKeyDown={
                  onRowClick
                    ? (event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          onRowClick(row);
                        }
                      }
                    : undefined
                }
              >
                {columns.map((column) => (
                  <td key={column.id} className={column.numeric ? `num ${column.className ?? ''}` : column.className}>
                    {column.cell(row)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {/* Outside the scroller: on a narrow screen the message wraps to the card, not to a table wider than it. */}
      {/* The table names it as its description, so a reader who lands on the table hears why it is empty. */}
      {shown.length === 0 && (
        <div id={`${id}-empty`} className="tbl-empty">
          {loading ? <p className="notice">Loading…</p> : noSearchMatches ? (
            <EmptyState
              title="No matching results"
              action={
                <button type="button" className="btn btn-secondary" onClick={() => { setQuery(''); searchInput.current?.focus(); }}>
                  Clear search
                </button>
              }
            >
              {server === undefined ? 'Nothing matches' : 'Nothing on this page matches'} “{query.trim()}”. Try another search or clear it to see the {server === undefined ? 'list' : 'rows on this page'}.
            </EmptyState>
          ) : empty}
        </div>
      )}
      {server !== undefined ? (
        (server.hasNext || server.hasPrevious) && (
          <div className="pager tbl-cap">
            <button type="button" className="btn btn-secondary" disabled={!server.hasPrevious} onClick={server.onPrevious}>
              Previous
            </button>
            <button type="button" className="btn btn-secondary" disabled={!server.hasNext} onClick={server.onNext}>
              Next
            </button>
          </div>
        )
      ) : (
        filtered.length > 25 && (
          <div className="pager tbl-cap">
            <div className="pager-details">
              <label className="pager-size" htmlFor={`${id}-size`}>
                Rows
                <select id={`${id}-size`} className="input input-narrow" value={pageSize} onChange={(event) => setPageSize(Number(event.target.value))}>
                  {[25, 50, 100].map((size) => (
                    <option key={size} value={size}>
                      {size}
                    </option>
                  ))}
                </select>
              </label>
              <span className="subtle">
                Page {page + 1} of {pages}
              </span>
            </div>
            <div className="pager-actions">
              <button type="button" className="btn btn-secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>
                Previous
              </button>
              <button type="button" className="btn btn-secondary" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>
                Next
              </button>
            </div>
          </div>
        )
      )}
    </div>
  );
}
