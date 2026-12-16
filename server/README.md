# Upload service (Vercel)

Backs the **Open in Bambu Studio** button of the web app. Bambu Studio opens
`bambustudio://open?file=<url>` by downloading the URL itself, so a design made in
the browser has to be reachable on the internet for a moment.

- `POST /api/upload`: body = the 3MF (max 4 MB, must be a generator 3MF, request
  must come from slmnn.fi or localhost). Stores it in Vercel Blob under a random
  name and returns `{"url": "https://....public.blob.vercel-storage.com/markers/....3mf"}`.
- `api/cleanup`: private scheduled function (`vercel.json` `schedules`, daily),
  deletes uploads older than 24 hours. It has no public URL.

Deploy (project root = this `server/` folder):

```
npx vercel link            # once: create/link the project
npx vercel blob create-store disc-golf-marker-uploads   # once: public Blob store, connect it to the project
npx vercel deploy --prod
```

Then set `UPLOAD_URL` in `web/js/config.js` to `https://<project>.vercel.app/api/upload`.
