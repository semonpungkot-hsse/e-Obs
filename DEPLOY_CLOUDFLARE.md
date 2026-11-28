# Panduan Hosting & Deploy di Cloudflare Pages — e.Obs

Panduan lengkap untuk men-deploy aplikasi **e.Obs (HSE Observations Mobile App)** ke **Cloudflare Pages** beserta **Cloudflare Pages Functions** (`/api/gateway`).

> **Catatan**: Repository ini sudah mendukung **Netlify dan Cloudflare Pages secara bersamaan** tanpa mengubah `index.html`. Cloudflare Pages otomatis menggunakan folder [`functions/api/`](./functions/api/gateway.js).

---

## 1. Prasyarat
1. **Google Apps Script (`code.js` & `appsscript.json`)** sudah di-deploy sebagai **Web App** (`Execute as: Me`, `Who has access: Anyone`).
2. Kode terbaru sudah di-push ke GitHub (`git push -u origin main`).
3. Anda memiliki akun [Cloudflare](https://dash.cloudflare.com) yang terhubung ke GitHub.

---

## 2. Langkah Deploy di Cloudflare Pages

> [!IMPORTANT]
> **Pilih Cloudflare Pages, BUKAN Cloudflare Workers!**
> Di halaman **Workers & Pages > Create**, Cloudflare menampilkan pilihan *Workers* di bagian atas. Jangan pilih *Workers* (karena akan memicu error `wrangler: Automatic configuration cannot migrate Pages Functions to Workers yet`). Klik link kecil **"Looking to deploy Pages? Get started"** (tab **Pages**) di bagian bawah.

1. Login ke [dash.cloudflare.com](https://dash.cloudflare.com).
2. Di menu kiri, pilih **Workers & Pages > Create > klik tab/link "Pages" (*Looking to deploy Pages? Get started*) > Connect to Git**.
3. Pilih akun GitHub Anda dan pilih repository **`semonpungkot-hsse/e-Obs`**, lalu klik **Begin setup**.
4. Isi konfigurasi build berikut:
   - **Project name**: `e-obs` *(nanti URL-nya menjadi `https://e-obs.pages.dev`)*
   - **Production branch**: `main`
   - **Framework preset**: `None`
   - **Build command**: *(kosongkan)*
   - **Build output directory**: `.` *(titik, artinya root folder)*
5. Buka bagian **Environment variables** (untuk **Production** dan **Preview**), lalu tambahkan 3 variabel berikut:
   - `GAS_PRIMARY_URL`: URL Web App GAS utama (Read/Write dengan `LockService`).
   - `GAS_NODES`: Daftar URL Web App GAS dipisahkan koma untuk Load Balancing `GET`. Jika baru punya 1 akun GAS, isi sama dengan `GAS_PRIMARY_URL`.
   - `GROQ_API_KEY`: API key Groq Anda untuk fitur **AI HSE Assist**.
6. Klik **Save and Deploy**. Cloudflare akan mem-build dan mengaktifkan `functions/api/gateway.js` secara otomatis dalam ±30 detik.

---

## 3. Cara Update & Custom Domain

- **Auto-Deploy**: Setiap `git push` ke branch `main`, Cloudflare Pages otomatis melakukan deploy versi baru.
- **Jika mengubah Environment Variables**: Masuk ke **Workers & Pages > e-obs > Settings > Environment variables**, ubah nilainya, lalu masuk ke tab **Deployments > Retry deployment** pada deployment terakhir agar env baru aktif.
- **Custom Domain**: Di tab **Custom domains**, Anda bisa menautkan domain perusahaan (mis. `obs.perusahaananda.com`) secara gratis dengan SSL otomatis.

---

## 4. Perbandingan Singkat: Cloudflare Pages vs Netlify

| Fitur | Cloudflare Pages | Netlify |
| :--- | :--- | :--- |
| **Bandwidth Gratis** | **Unlimited** | 100 GB / bulan |
| **Limit Request Function Gratis** | **100.000 request / hari** (~3 juta / bulan) | 125.000 request / bulan |
| **Edge Cache (`caches.default`)** | Sangat cepat di jaringan Edge global Cloudflare | Sangat baik (`s-maxage` CDN Netlify) |
| **Setup `.env` dari GitHub** | Input manual di Dashboard saat setup | Otomatis deteksi `.env.example` (*Paste a .env file*) |
| **Rekomendasi** | Cocok jika traffic sangat tinggi & butuh bandwidth unlimited | Cocok untuk setup tercepat 1-klik dari `.env.example` |
