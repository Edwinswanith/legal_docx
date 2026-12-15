// Plain-language messages for a Gemini key that is missing, rejected, out of
// quota or not allowed a model — shown to users instead of Google's raw error
// text (which never contains the key, but is unreadable).

const NO_KEY = 'No Gemini API key is set up. An admin can add one in Settings.';

/** @returns {string|null} a message when the error is about the key, else null */
function keyProblem(err) {
  if (!err) return null;
  if (err.code === 'NO_GEMINI_KEY') return NO_KEY;
  const status = Number(err.status);
  const text = String(err.message || '');
  if (status === 400 && /API key not valid|API_KEY_INVALID|API key expired/i.test(text)) {
    return 'Google rejected the Gemini API key (it may have been deleted or mistyped). An admin can update it in Settings.';
  }
  if (status === 403 || /PERMISSION_DENIED/.test(text)) {
    return 'The Gemini API key is not allowed to use this model — check that its Google project has the Gemini API enabled and billing set up.';
  }
  if (status === 429 || /RESOURCE_EXHAUSTED/.test(text)) {
    return 'The Gemini API key has reached its quota or rate limit. Check its limits and billing in Google AI Studio, then try again.';
  }
  return null;
}

/** Thrown when a Gemini call is attempted with no key configured. */
function noKeyError() {
  const err = new Error(NO_KEY);
  err.code = 'NO_GEMINI_KEY';
  return err;
}

module.exports = { keyProblem, noKeyError, NO_KEY };
