/** Build the date-facet query filters for the digital library. */
export function buildLibraryDateFilters(years = [], yearMonths = []) {
  const selectedYears = [...new Set(years.map(String))].sort();
  const selectedYearMonths = [...new Set(yearMonths.map(String))];

  if (selectedYearMonths.length === 0) {
    return {
      year: selectedYears.length ? selectedYears.join(',') : undefined,
      ym: undefined,
      isEmpty: false,
    };
  }

  const allowedYears = new Set(selectedYears);
  const ym = selectedYearMonths
    .filter(value => allowedYears.size === 0 || allowedYears.has(value.split('-')[0]))
    .sort();

  return {
    year: undefined,
    ym: ym.length ? ym.join(',') : undefined,
    isEmpty: ym.length === 0,
  };
}
