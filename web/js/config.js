// "Open in Bambu Studio" for a freshly generated design.
//
// Bambu Studio opens bambustudio://open?file=<https URL of a .3mf> (macOS:
// bambustudioopen://<URL>) by downloading the file itself, so the 3MF must be
// reachable on the internet. A static site cannot host generated files, so the
// button needs an upload endpoint: set UPLOAD_URL to a service that accepts
// POST <3mf bytes> (Content-Type: model/3mf) and answers {"url": "https://..."}
// The service in server/ (Vercel function + Vercel Blob, files kept ~1 day).
// Left empty, the button is hidden and users download the file instead.
export const UPLOAD_URL = 'https://disc-golf-marker-upload.vercel.app/api/upload';
