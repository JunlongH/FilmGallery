function classifyRollDeleteResponse(response) {
  if (response?.deleted === 1) return 'deleted';
  if (response?.deleted === 0) return 'not-found';
  return 'invalid';
}

function handleRollDeleteResponse(response, refreshRelatedData) {
  const outcome = classifyRollDeleteResponse(response);
  if (outcome === 'deleted' || outcome === 'not-found') refreshRelatedData?.();
  return outcome;
}

function handleRollDeleteError(error, refreshRelatedData) {
  if (Number(error?.status) === 404) {
    refreshRelatedData?.();
    return 'not-found';
  }
  return 'failed';
}

module.exports = { classifyRollDeleteResponse, handleRollDeleteResponse, handleRollDeleteError };
