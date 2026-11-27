/**
 * T6 phone URL builders: the two ntfy endpoints the phone talks to, derived from
 * the shared topic formula so the phone and the host meet on exactly the same
 * URL. Kept DOM-free on purpose: `phone/app.js` imports these, and the Node
 * cross-implementation test can import them too (no browser globals at all).
 */

/**
 * @param {string} baseUrl absolute http(s) ntfy base URL (trailing slash allowed)
 * @returns {string} the base with every trailing slash removed
 */
function trimmedBase(baseUrl) {
  if (typeof baseUrl !== 'string' || baseUrl.length === 0) {
    throw new TypeError('ntfy baseUrl must be a non-empty string');
  }
  const base = baseUrl.replace(/\/+$/, '');
  if (base.length === 0) throw new TypeError('ntfy baseUrl must not be only slashes');
  return base;
}

/**
 * @param {unknown} topic
 * @returns {string}
 */
function checked(topic) {
  if (typeof topic !== 'string' || topic.length === 0) {
    throw new TypeError('topic must be a non-empty string');
  }
  return topic;
}

/**
 * The SSE stream the phone listens on for sealed questions:
 * `baseUrl + '/' + topicFor('q', key) + '/sse'`.
 *
 * @param {string} baseUrl
 * @param {string} topic `topicFor('q', key)`
 * @returns {string}
 */
export function questionStreamUrl(baseUrl, topic) {
  return `${trimmedBase(baseUrl)}/${checked(topic)}/sse`;
}

/**
 * The POST target the phone sends its signed decision envelope to:
 * `baseUrl + '/' + topicFor('d', key)`.
 *
 * @param {string} baseUrl
 * @param {string} topic `topicFor('d', key)`
 * @returns {string}
 */
export function decisionPublishUrl(baseUrl, topic) {
  return `${trimmedBase(baseUrl)}/${checked(topic)}`;
}

/**
 * Where the page publishes its push subscription, so the host can reach this device
 * without any inbound connection to it: `baseUrl + '/' + topicFor('s', key)`.
 *
 * @param {string} baseUrl
 * @param {string} topic `topicFor('s', key)`
 * @returns {string}
 */
export function subscriptionPublishUrl(baseUrl, topic) {
  return `${trimmedBase(baseUrl)}/${checked(topic)}`;
}

/**
 * A one-shot read of the question topic's recent history, used when the page
 * opens: an ntfy `/json` stream only carries what is published *after* it is
 * attached, so a question that arrived while the app was closed (or while the
 * stream was reconnecting) would otherwise never be seen. `poll=1` asks ntfy
 * for the cached messages and closes the response instead of streaming.
 *
 * @param {string} baseUrl
 * @param {string} topic `topicFor('q', key)`
 * @param {string} [since] ntfy duration, e.g. `'2m'`
 * @returns {string}
 */
export function questionHistoryUrl(baseUrl, topic, since = '2m') {
  if (typeof since !== 'string' || !/^\d+[smhd]$/.test(since)) {
    throw new TypeError("questionHistoryUrl(): since must be an ntfy duration like '2m'");
  }
  return `${trimmedBase(baseUrl)}/${checked(topic)}/json?poll=1&since=${since}`;
}
