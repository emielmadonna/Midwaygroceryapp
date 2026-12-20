# Live cam on midwayplain.com

**Current setup (Dec 2026):** the store's Reolink uploads a still to Lake
Wenatchee Info sunrise to sunset. Choose **Refreshing photo** and paste
`https://lakewenatcheeinfo.com/wp-json/lwi/v1/cam/434499dd9c`. Our server
(`/api/public/live-cam.jpg`) fetches the newest frame at most once a minute
and serves it from midwayplain.com; visitors' pages refresh it every minute.
Later, point the Reolink's FTP upload at our own storage to drop the middleman.

The website can show the camera four ways. Pick one, then paste the link in
**Admin › Website › Live cam** (or tell Midway in chat: "put the live cam on the site, here's the link …").

| Option | Best for | What to paste | Cost |
|---|---|---|---|
| **YouTube Live** (recommended) | Any camera with RTSP, or a phone/OBS | `youtube.com/live/…` link | Free, unlimited viewers |
| **Stream link (.m3u8)** | Cloudflare Stream / Mux / camera cloud | the `.m3u8` URL | ~$1–5/mo at our traffic |
| **Camera share page** | Cameras with a public share link (e.g. some Reolink/Ubiquiti/Angelcam) | the share/embed URL | Varies |
| **Refreshing photo** | Slow upload, or privacy (no video) | an image URL the camera updates | Free |

## Setting up YouTube Live from an IP camera

1. On the camera's app, turn on **RTSP** and note the address, e.g. `rtsp://user:pass@192.168.1.50:554/h264Preview_01_main`.
2. In YouTube Studio › **Go live › Stream**, copy the **stream key** (enable "24/7 / never ending" if offered).
3. Easiest relay: a cheap always-on device at the store (old laptop, Raspberry Pi 5, or a NAS) running:
   ```
   ffmpeg -rtsp_transport tcp -i "rtsp://…camera…" -f lavfi -i anullsrc \
     -c:v copy -c:a aac -f flv "rtmps://a.rtmp.youtube.com/live2/STREAM_KEY"
   ```
   Some cameras (Reolink, Amcrest, many Hikvision) can push RTMP to YouTube directly — no relay needed.
4. Paste the public `youtube.com/live/…` link in the admin and press **Turn on**.

Tips: "Only show while the store is open" hides the player after hours. Aim
the camera at the pumps/parking and away from the register and faces.
Upload needs about 2–4 Mbps for 1080p.

**Never paste the camera's own `rtsp://` address or its password into the website** — it would be public.
