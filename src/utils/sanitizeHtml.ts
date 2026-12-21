import DOMPurify from 'dompurify';

// Shared HTML sanitizer for rendered chat markdown (desktop + Chud Code Mobile).
// Chat content can contain text an agent copied from untrusted web pages or files,
// so anything that can execute script must be removed before it touches innerHTML.

// DOMPurify's default URI allowlist plus file: (desktop renders local images via file:///).
const ALLOWED_URI_REGEXP = /^(?:(?:https?|mailto|tel|file):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;

/** Attributes that hold a URL the page may fetch or navigate to. */
const URL_ATTRS = ['src', 'href', 'xlink:href', 'poster', 'background', 'action', 'cite', 'longdesc', 'lowsrc', 'data', 'ping'];

/**
 * True for a URL that, in a page loaded from file://, would open a network share and send the user's
 * NTLM hash: `//host`, `\\host`, `/\host`, `\/host` (protocol-relative, so file://host), a file: URL
 * with a host, or a file: path that starts with two (possibly encoded) slashes or backslashes.
 * Browsers drop tabs and newlines inside URLs and leading spaces/control characters, so those are
 * ignored here too.
 */
export function isNetworkPathUrl(raw: string): boolean {
  // eslint-disable-next-line no-control-regex
  const v = (raw || '').replace(/[\t\n\r]/g, '').replace(/^[\u0000-\u0020]+/, '');
  if (/^[\\/]{2}/.test(v)) return true;
  const m = /^file:(.*)$/i.exec(v);
  if (!m) return false;
  let rest = m[1];
  try {
    rest = decodeURIComponent(rest);
  } catch {
    return true;
  }
  // file://<host><path>: any host but localhost is a network share (`file:/\host` counts too).
  let pathPart = rest;
  const withHost = /^[\\/]{2}([^\\/]*)(.*)$/.exec(rest);
  if (withHost) {
    if (withHost[1] && withHost[1].toLowerCase() !== 'localhost') return true;
    pathPart = withHost[2];
  }
  // file:////host and file:///%5C%5Chost: the path itself starts like a UNC path.
  return /^[\\/]{2}/.test(pathPart);
}

let hooksInstalled = false;

function installHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    // Drop network-path URLs (UNC over file:) from any URL attribute; the main process also cancels them.
    for (const name of URL_ATTRS) {
      const val = node.getAttribute?.(name);
      if (val && isNetworkPathUrl(val)) node.removeAttribute(name);
    }
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') || '';
      if (href && !href.startsWith('#')) {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noreferrer noopener');
      }
    }
  });
}

export function sanitizeHtml(html: string): string {
  installHooks();
  return DOMPurify.sanitize(html, {
    ALLOWED_URI_REGEXP,
    // No inline CSS (prevents fake overlays / UI spoofing) and no form controls or embeds.
    FORBID_TAGS: ['style', 'form', 'input', 'textarea', 'select', 'iframe', 'object', 'embed', 'link', 'meta', 'base'],
    FORBID_ATTR: ['style', 'formaction', 'srcset'],
  });
}
