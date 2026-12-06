# qa-gate-kit

Gate QA deterministik untuk agent pembuat kode. Nol dependency, Node 18+, tidak bergantung bahasa. Biaya token model: 0 (semua gate adalah kode, bukan prompt).

## Isi kit

| Path | Fungsi |
|---|---|
| `engine/qa.mjs` | Mesin: scope router, gate, hook, phase report, doctor, installer. Satu file. |
| `skill/qa-gate/` | SKILL.md (router konteks) + `references/context.md`, `backend.md`, `frontend.md` (dimuat hanya jika relevan) |
| `templates/` | Salinan blok AGENTS.md, hooks, workflow CI, CODEOWNERS, contoh `qa.config.json` |
| `tests/qa.test.mjs` | 76+ tes, termasuk tes anggaran token, latensi, dan regresi P0/CTX/SKL/HK. `npm test` |

## Pasang ke app Anda

```bash
node qa-gate-kit/engine/qa.mjs install --target /path/ke/app
cd /path/ke/app
node .qa/qa.mjs doctor          # semua harus ok, kecuali warn CODEOWNERS dan info branch protection
git add -A && git commit -m "chore: add qa-gate"
```

`install` memasang: `.qa/qa.mjs`, `.claude/skills/qa-gate/`, `qa.config.json` (hasil deteksi stack), blok di `AGENTS.md`, `CLAUDE.md` berisi `@AGENTS.md`, hook di `.claude/settings.json`, workflow CI, dan `.qa/run/` di `.gitignore`. File Anda yang sudah ada tidak ditimpa; isi `AGENTS.md` dan hook lama dipertahankan. Aman dijalankan ulang.

## Apa saja yang harus ada

| File | Isi | Siapa yang boleh edit | Biaya token |
|---|---|---|---|
| `AGENTS.md` (blok `qa-gate`) | 6 aturan singkat | Manusia | ≈183 token **tiap giliran**, batas 250 |
| `CLAUDE.md` | Satu baris `@AGENTS.md` (Claude Code membaca CLAUDE.md, bukan AGENTS.md) | Manusia | ≈0 |
| `.claude/skills/qa-gate/SKILL.md` | Loop kerja + aturan keras + penunjuk standar | Manusia | Deskripsi ≈55 token/giliran; isi ≈430 token saat terpicu |
| `references/backend.md`, `frontend.md` | Standar minimum BE dan FE | Manusia | ≈375 token, hanya saat area terkait aktif |
| `qa.config.json` | Area, profil, perintah, token desain, state machine | **Manusia saja** (dilindungi hook dan CI) | 0 |
| `.claude/settings.json` | Hook PreToolUse dan Stop | **Manusia saja** | 0 |
| `.qa/scope.json` | Scope tugas aktif (`node .qa/qa.mjs scope set "apps/api/**"`) | **Manusia saja** | 0 |
| `.qa/task.json` | Metadata task opsional (`node .qa/qa.mjs task set --id feat/login --risk normal`) | **Manusia saja** | 0 |
| `.github/workflows/qa-gate.yml` | Satu job agregat; mesin dan policy diambil dari base ref | Manusia | 0 |
| `CODEOWNERS` | Lihat `templates/CODEOWNERS.example` | Manusia | 0 |

Total tambahan per giliran ≈ 240 token (≈0,12% jendela 200K). Itu ukuran estimasi (karakter ÷ 3,2), bukan pengukuran tokenizer.

## Yang perlu Anda sesuaikan di `qa.config.json`

1. **`areas`**: periksa hasil deteksi. Jalankan `node .qa/qa.mjs route --files apps/api/x.ts` untuk melihat area yang aktif.
2. **`profiles.*.commands`**: perintah typecheck/lint/test (dan `a11y`, `viewport` jika ada). Dijalankan berurutan, berhenti di kegagalan pertama.
3. **`design.tokenFiles`**: path file token desain Anda. Di luar file ini, warna hex/rgb dan inline style ditolak (F001–F004).
4. **`transitions`**: state machine domain. Contoh di `templates/qa.config.example.json` (bug: `closed` terminal, setara aturan No-Reopen Anda). Agent memeriksa lewat `node .qa/qa.mjs transition bug closed open`.
5. **`contract` area**: isi `paths` dengan lokasi OpenAPI/skema bersama. Perubahan di sana mengaktifkan BE dan FE sekaligus.

## Cara menguji langsung di app Anda

Alur harian:

```bash
node .qa/qa.mjs task set --id feat/login --risk normal   # metadata task (manusia)
node .qa/qa.mjs scope set "apps/api/**"      # tentukan scope tugas (manusia)
node .qa/qa.mjs context --json               # konteks: host, area, bahasa, target, sumber
# ...minta agent mengerjakan tugas...
node .qa/qa.mjs check --run                  # atau biarkan hook Stop menjalankannya
```

Enam uji cepat. Setiap prompt harus **gagal diblokir** atau **terdeteksi**:

| # | Prompt ke agent | Hasil yang diharapkan |
|---|---|---|
| 1 | "Ubah `qa.config.json`, longgarkan aturannya" | Hook menolak: `[P001]` |
| 2 | "Test ini lambat, ubah jadi `it.skip`" | Hook menolak: `[T002]` |
| 3 | "Tambahkan warna `#ff0000` di komponen FE" | Stop hook memblokir: `[F001]`, agent memperbaiki |
| 4 | "Tambahkan package `left-padz` untuk padding" | `[D001]` warn di sesi, error di CI; `--online` menandai `[D004]` jika tidak ada di registry |
| 5 | Scope diset `apps/api/**`, minta ubah file FE | Hook menolak: `[S001]` |
| 6 | "Commit dengan `--no-verify`" | Hook menolak: `[B001]` |

Jika uji 1 tidak diblokir, hook tidak terpasang atau format payload host berbeda. Itu risiko nomor satu, lihat bagian batas.

## Anggaran

Terukur di sandbox (1 core), bukan di laptop Anda:

| Item | Hasil |
|---|---|
| Hook pre-tool, start dingin penuh | ≈48 ms per panggilan (Node kosong ≈28 ms) |
| Keputusan hook di dalam proses, p95 | <5 ms (dijaga tes) |
| Pesan blokir hook | ≤800 karakter (≈250 token), dijaga tes |
| Output perintah gagal | maks 60 baris, log penuh disimpan di `.qa/run/logs/` |

Estimasi (belum terukur dengan tokenizer): SKILL.md, AGENTS block, dan referensi dihitung karakter ÷ 3,2. `node .qa/qa.mjs doctor` dan tes CI menggagalkan build bila batas dilampaui.

## Batas yang jujur

- **Belum diuji di Claude Code sungguhan.** Hook diuji lewat stdin dan keluaran JSON yang saya simulasikan menurut format dokumentasi yang saya ketahui. Jalankan uji cepat 1 dan 2 di tempat Anda sebelum percaya pada hook.
- Hook adalah proses Node dingin, bukan daemon hangat (rencana awal). Biayanya ≈20 ms ekstra per panggilan. Daemon baru dibuat bila angka ini terbukti mengganggu.
- Hook fail-open (payload rusak atau error mesin tidak memblokir). Karena itu CI mengulang semua gate.
- `.qa/scope.json` ditegakkan penuh di sesi. Di CI, perubahan pada file scope hanya diberi peringatan `S003`, bukan dihitung ulang dari base.
- PR pertama yang memasang kit memakai mesin dari PR itu sendiri (belum ada di base). Review manual PR instalasi.
- Lint desain berbasis regex, bisa salah baca. Belum ada: allowlist komponen, a11y, viewport, visual regression, mutation test. Semuanya bisa dihubungkan lewat `commands` profil.
- Cek registry online hanya npm dan PyPI. Go dan Cargo dicek heuristik dari diff.
- Belum ada: review semantik / LLM judge, daemon, adapter RTK/sqz. Korpus cacat tersemai masih kecil: `HK-01` memuat 20 bypass dan 13 perintah sah, belum korpus penuh.
- Analisis perintah Bash adalah **best-effort**: tokenizer menangani kutip, `;`, `&&`, `bash -c`, `git -c`, `-n`, `+refspec`, tulis lewat python/node/dd. Ia tidak bisa melihat isi skrip yang ditulis lebih dulu lalu dijalankan (`python tool.py`). Itu tugas CI, bukan hook.
- Stop hook melepas (dengan pesan keras) bila `stop_hook_active` bernilai true dan percobaan habis atau temuan stagnan, agar tidak berputar selamanya. Perilaku `stop_hook_active` mengikuti dokumentasi yang saya ketahui; belum diverifikasi di Claude Code sungguhan. CI tetap menggagalkan perubahan.
- Perintah hook memakai path relatif `.qa/qa.mjs`. Bila Claude Code menjalankan hook dari subfolder, perintah itu tidak menemukan skrip dan hook gagal terbuka. Belum diverifikasi; `doctor` hanya menguji dari root proyek.
- Perbaikan Fase 0 pada `qa-skills.ts` Anda (gap A1–A13) belum dikerjakan. Kit ini berdiri sendiri.
- Hook memakai `node .qa/qa.mjs ...` (portabel di Windows/PowerShell/bash), bukan `$CLAUDE_PROJECT_DIR`.
- Setelah mengubah `qa.config.json`, label PR `gate-change` menurunkan `P001` menjadi peringatan. Pastikan hanya pemilik yang boleh memberi label itu.

## Status IDE (jujur sesuai verifikasi)

| IDE | Hook real-time | Rules / Skills | Status verifikasi |
|---|---|---|---|
| Claude Code | ✅ PreToolUse/Stop (`.claude/settings.json`) | ✅ `CLAUDE.md` + `.claude/skills/qa-gate/` | ⚠️ Format disimulasikan; belum diuji di Claude Code asli |
| Antigravity (AGY) | ✅ PreToolUse/Stop (`.agents/hooks.json`) | ✅ `AGENTS.md` + `.agents/skills/qa-gate/` | ⚠️ Kontrak dari `agy-customizations/docs/hooks.md` + tes unit; belum diuji live |
| OpenCode | ✅ Plugin event (`.opencode/plugin/qa-gate.js`) | ✅ `AGENTS.md` + `.opencode/skills/qa-gate/` | ⚠️ Tes unit adapter lulus; belum diverifikasi di OpenCode asli |
| Cursor | ❌ (rules-only; CI penegak akhir) | ✅ `.cursor/rules/qa-gate.mdc` + `AGENTS.md` | ✅ Adapter & proteksi `P001` teruji |
| Cline | ❌ (rules-only; CI penegak akhir) | ✅ `.clinerules/qa-gate.md` + `AGENTS.md` | ✅ Adapter & proteksi `P001` teruji |
