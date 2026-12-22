# DentoSense

Dental clinic management system for a single clinic, running entirely on the clinic's own network.

- **Patients**: the secretary registers them; each patient has a portal with details, medical alerts, photos and X-rays, visit notes and appointments.
- **Images**: take a photo with a tablet or phone camera, or drag in X-ray and scanner files. They are stored on the clinic's own computer.
- **Today's queue**: booked → waiting room → in the chair → finished, shared by everyone.
- **Staff roles**: admin, dentist, secretary and assistant each have different permissions.
- **Live updates**: when anyone changes something, every other screen updates within about a second.
- **Activity log and backups**: every change is recorded, and the database is backed up automatically every day.
- **No internet and no installation**: copy the folder and double-click **Start DentoSense.bat**.

**See [GUIDE.md](GUIDE.md) for installation, daily use and how the system is built.**

```text
node server.js         # run (needs Node.js 22.13+; or use the bundled runtime\node.exe)
node tests/smoke.js    # end-to-end test
powershell -ExecutionPolicy Bypass -File tools\make-portable.ps1   # build the USB-ready package
```
