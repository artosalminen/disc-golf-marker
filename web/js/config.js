// "Open in Bambu Studio" for a freshly generated design.
//
// Bambu Studio opens bambustudio://open?file=<https URL of a .3mf> (macOS:
// bambustudioopen://<URL>) by downloading the file itself, so the 3MF must be
// reachable on the internet. A static site cannot host generated files, so the
// button needs an upload endpoint: set UPLOAD_URL to a service that accepts
// POST <3mf bytes> (Content-Type: model/3mf) and answers {"url": "https://..."}
// (for example a small Cloudflare Worker storing files in R2 for a day).
// Left empty, the button is hidden and users download the file instead.
export const UPLOAD_URL = '';

// A 3MF hosted with the site, opened with the same link format.
export const EXAMPLE_3MF = 'files/example-marker.3mf';
