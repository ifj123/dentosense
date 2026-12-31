# DentoSense guide

1. [How it works (the big picture)](#1-how-it-works)
2. [Installing at the clinic](#2-installing-at-the-clinic)
3. [First start and adding staff](#3-first-start-and-adding-staff)
4. [Daily workflow](#4-daily-workflow)
5. [Roles and permissions](#5-roles-and-permissions)
6. [Backups and moving to a new computer](#6-backups-and-moving-to-a-new-computer)
7. [Troubleshooting](#7-troubleshooting)
8. [For developers: how it is built](#8-for-developers-how-it-is-built)

---

## 1. How it works

```
              Clinic Wi-Fi router / network switch (no internet needed)
           ┌───────────────┬───────────────┬───────────────┐
   ┌───────┴──────┐  ┌─────┴──────┐  ┌─────┴──────┐  ┌─────┴──────┐
   │ SERVER laptop│  │ Reception  │  │ Dentist's  │  │ Tablet /   │
   │ runs         │  │ laptop     │  │ laptop     │  │ phone for  │
   │ DentoSense + │  │ (browser)  │  │ (browser)  │  │ photos     │
   │ stores ALL   │  │            │  │            │  │ (browser)  │
   │ the data     │  │            │  │            │  │            │
   └──────────────┘  └────────────┘  └────────────┘  └────────────┘
```

- **One** computer is the **server**. It runs DentoSense and keeps the database and every photo in its `data` folder. Pick a computer that stays at the clinic and is switched on during opening hours, such as the reception desktop.
- **Every other device** only needs a web browser. Staff open `http://<server-address>:3000` and log in with their own account. Nothing is installed on those devices and nothing is stored on them.
- **Online or offline**: the system never uses the internet. It only needs the devices to be connected to the same router or switch, which works even when the internet connection is down.
- **Live updates**: every open screen keeps a connection to the server. When the secretary checks a patient in, the dentist's queue updates within about a second, and a small notification shows who did what.
- If the server computer is switched off, the other devices show a red **"Lost connection"** banner and reconnect automatically when it comes back.

> Why one central server instead of a separate copy on each laptop? With separate copies, two people could edit the same patient while apart, and someone would have to merge the changes. Patient records cannot afford that risk. With a single server, there is always exactly one up-to-date record.

---

## 2. Installing at the clinic

### Step A: build the package (once, on your own computer)

Your computer has Node.js. The clinic computers do not need it, because the build copies `node.exe` (a single file) into the package.

```powershell
cd C:\Users\ADMIN\dentosense
powershell -ExecutionPolicy Bypass -File tools\make-portable.ps1
```

This creates `dist\DentoSense\` (a folder ready to copy) and `dist\DentoSense.zip`. Copy either one to a USB stick.

### Step B: set up the server computer

1. Copy the `DentoSense` folder to the server computer, for example to `C:\DentoSense`. Avoid the Desktop or a OneDrive folder, because OneDrive syncing can lock the database file.
2. Double-click **`Start DentoSense.bat`**. A black window opens showing the addresses, and the browser opens DentoSense. **Keep the black window open**, because closing it stops the system. You can minimise it.
3. Double-click **`Allow-Network-Access.bat`** **once** and answer **Yes** to the Windows administrator prompt. This lets other devices through the Windows Firewall. When it asks whether to mark the network as *Private*, answer **Y** if you are connected to the clinic's own network.
4. Optional: double-click **`Add-To-Startup.bat`**, so DentoSense starts by itself whenever the server computer is logged in.
5. Recommended: in Windows **Settings → System → Power**, set *Sleep* to **Never** while plugged in. A sleeping server disconnects everyone.
6. Recommended: in the router settings, give the server a **fixed IP address** (called a "DHCP reservation"). Otherwise the address (for example `192.168.1.11`) can change after a restart, and the bookmarks on the other devices stop working.

### Step C: connect the other laptops, tablets and phones

1. Connect them to the **same Wi-Fi or network** as the server.
2. Open Chrome or Edge and type the address shown in the server's black window, for example `http://192.168.1.11:3000`. The address also appears in DentoSense under **Settings & network**, with a *Copy* button.
3. Bookmark it, or drag the address from the address bar onto the desktop to make a shortcut.

---

## 3. First start and adding staff

1. The first time DentoSense opens, it asks you to create the **administrator** account (for example, the clinic owner).
2. Go to **Staff & roles → Add staff member** and create an account for each person, with their role and a temporary password.
3. Each person logs in on any device and changes their password under **Settings & network → My password**.
4. To change the clinic name shown in the app, edit `"clinicName"` in `config.json` and restart DentoSense.

Every person should have their own account. The activity log records who did what, which only means something if people do not share logins.

---

## 4. Daily workflow

| Who | What they do |
|---|---|
| **Secretary** | The **Today** screen is the home page: a search box, the buttons **Check in a patient** and **+ New patient**, and the queue. A new patient: **+ New patient** → name (plus phone etc. if known; the rest is under *More details*. Allergies and medical conditions are not asked here: the dentist records them in the visit notes, and they can be corrected later with **Edit patient**) → **How will the patient pay?** (required) *Insurance: treatment*, *Insurance: consultation only* or *Cash / other* (for insurance, also the provider, member number and the **insurance limit**: the amount the insurer covers for this patient; optional, and it can be added or changed later with **Edit patient**). This choice decides the bill: **insurance** → the secretary enters the insurance to be billed (no payment options), **cash / other** → the dentist enters the cost and the secretary takes payment. It can be changed any time with **Edit patient**, but never left empty. Older patients registered before this question show **⚠ Payment type not set**; their visit asks for it under *Bill & payment* before any cost can be entered → if the patient is here now, tick **Check in now** (it starts unticked) and choose the reason and dentist → **Register patient**. A returning patient: **Check in a patient** and pick them. Choose the **Dentist** (or *Any dentist*). The patient appears in *Waiting*, and the chosen dentist gets an orange alert on their screen. If that dentist already has someone at this time, or the patient already has a booking today, DentoSense says so. You can then use the existing booking, **Check in anyway**, or go back and pick another dentist. **Insurance patients: insurance limit per visit.** When an insurance patient arrives (**✓ Patient has arrived**, the button on the queue card, **Check in**, registering with *Check in now*, or *Arrived late*), DentoSense asks for the **insurance limit for this visit** before they move to *Waiting*. The last limit recorded is filled in, so just confirm it or type the new one. If the insurer does not disclose the limit, tick **🙈 Hidden** instead of typing an amount: the visit then shows *Insurance limit: Hidden*. If the treatment was **already billed** to the insurer (for example on an earlier visit), tick **🧾 Already billed** instead: the visit then shows *Insurance limit: Already billed*. It is saved on that visit (shown in *Bill & payment*, with **change** to correct it) and the dentist sees it at the top of the Doctor's notes. Only a dentist can call the patient in. When the dentist is done, the patient moves to the **Payment** column and the secretary gets an orange alert. Click the card (**Take payment & end visit**) to open the **visit screen**, enter the **amount paid** (amount, how they paid, receipt no.). The screen shows the **total cost**, what has been **paid** and the **balance remaining**; patients may pay in parts, on this visit or later. The dentist's **Treatment done**, **Billing: what to charge**, **Medicine** and **Next appointment** appear to the secretary in a blue *From Dr …* box at the top of *Bill & payment* (as soon as the dentist saves them or returns the patient; the rest of the doctor's notes stay private), so the secretary knows what to put on the bill or the insurance claim form and when to book the next appointment (the *Next appointment* note also shows on each visit in the patient file's *Visits* tab). The visit's photos and X-rays show below *Bill & payment* (view only); the cost description is filled in from it. For **insurance** patients the secretary enters the **amount to be paid by the insurance company** under *Bill & payment* (*To be paid by SHA*, with an optional claim/approval number). It becomes an insurance claim and doesn't count towards what the patient owes. There are no payment options for insurance patients: just enter the insurance to be billed and end the visit. If the patient ends up owing something (for example a rejected claim), the payment form appears so it can be collected. A part the patient pays themselves can be added from the patient file (**+ Cost** → *Who pays*: *Patient pays*). For **cash / other** patients the dentist enters the cost. Payment can only be recorded on the visit once the dentist has clicked **↩ Return to secretary** (until then the payment section shows 🔒). Finally click **✓ End visit**. Only the front desk can end a visit, and only after the dentist has returned the patient. **A mistake in the notes or the cost?** While the patient is at payment, click **↩ Return to dentist to correct** and write what needs correcting (required), e.g. *cost entered twice*. The patient goes back to the dentist's *Waiting* column with an orange *↩ To correct* note, and the dentist gets an alert. The dentist calls them in, fixes it and returns them to the desk as usual (the note then disappears). |
| **Dentist** | Each dentist's **Today** queue shows only **their own patients** plus those for *any dentist*; patients for another dentist don't appear there, and only the chosen dentist gets the alert. The **Appointments** page still shows everyone's appointments, but a dentist can only **open** their own and those for *any dentist*. Another dentist's appointment shows *"Dr X's patient"* instead of **Open**. When a dentist calls in a patient booked for *any dentist*, that patient becomes theirs. For insurance patients, the top of the **Doctor's notes** shows a blue line with the insurer and the **insurance limit** (or *insurance limit not recorded*), so the dentist can plan treatment within it; the limit also shows in the payment-type tag on the visit and patient file. Clicks the patient's card in the queue → **Call to the chair** (until then the visit is locked 🔒: nobody can add notes, costs, amounts of insurance to be billed, payments or photos to it). To look back at the patient's file at any time during the visit, click **📂 Patient history** at the top of the visit: a panel opens on the right with *Past visits*, *Doctor's notes*, *Photos & X-rays* and *Old records*. Click **← Back to visit** (or press Esc) to return; anything typed in the notes stays. A new patient shows a **✨ First visit** tag instead, and the panel says there are no earlier visits. The dentist's notes, cost and photos can only be entered **while the patient is in the chair**: once returned to the secretary the notes and photos become read-only (*closed*) and only an administrator can correct them. The **treatment cost** of a cash patient is the exception: the dentist can still add, correct or remove it (and set *Already billed* / *No bill*) on their own visit after the patient has left the chair, even once the visit is finished, for example to add an X-ray they forgot. The front desk sees the new balance straight away → writes the **Doctor's notes** (allergies and medical conditions, which are filled in from the patient's file and saved back to it so every red warning updates; then, in this order: chief complaint, **examination**, investigations, diagnosis, **📋 Treatment plan** (the planned treatment, e.g. *RCT 36 over 2 visits, then crown*), **🦷 Treatment done**, **💊 Medication** and **🧾 Billing: what to charge** (the blue boxes, which are what the front desk sees when the patient is returned to them), **Next appointment** and **🗒 Patient notes** (anything else about the patient, e.g. *very anxious, prefers afternoons*); everything except the blue boxes stays private) → for **cash / other** patients enters the **treatment cost** under *Bill & payment* (e.g. *Root canal 36 – 15,000*). This is required: a cash patient cannot be returned to the secretary until the cost is entered; for insurance patients the secretary does → adds photos/X-rays if needed → **↩ Return to secretary for payment** (this saves the notes; the dentist does not end the visit). The small button on each queue card does the next step without opening the visit (**Call in**, then **↩ Return to secretary**). The patient's payment type (🛡 insurance or 💵 cash) shows as a small tag on the queue card, the visit screen and the patient file. **Allergies and medical conditions** are shown in a red box at the top of the visit screen and the patient file, and as red tags on queue cards and lists. |
| **Patient file** | Has three tabs. **Visits**: everything that happened, newest first. Each visit shows its notes, payment and photos together, with any upcoming appointments on top and **Total cost / Paid / Balance remaining** above the list (a red *Balance due* tag also shows in the header). Use **+ Past visit** for an old visit, **+ Cost** (dentist/admin) for a cost not tied to one visit, such as a full braces treatment, and **+ Payment** for a part payment made later. **Details**: the doctor's general notes about the patient, then their contact, medical and insurance details. **Edit details** and **Delete patient** (admin and dentists) are here. **Images**: every photo and X-ray. |
| **Dentist, assistant or admin** | Taking pictures (the secretary can **view**, print, download and save photos and X-rays as PDF, but cannot add, edit or delete them): on the visit screen, or patient file → **Images** → **📷 Take photo**. On a tablet or phone this opens the camera directly. Photos are made smaller on the device before uploading (at most 2400 pixels, saved as JPG, which also converts iPhone HEIC photos), so uploads are quick and a tablet does not run out of memory between photos. Pictures with the type *X-ray*, *OPG / Panoramic*, *CBCT* or *Document / Form* are uploaded at full size, untouched: choose the right type before uploading an X-ray. On a laptop, **Choose files…** or drag-and-drop works for X-ray software exports, intraoral camera pictures or scanned forms. **Printing**: open an image and click **🖨 Print** (or **🖨 Print all** for the whole set), or on the patient's **Images** tab click **🖨 Print all** (pick a type first, e.g. *X-ray*, to print only those). Each image prints on its own page with the clinic, patient name, file number, type, caption and date. Choose a printer or *Save as PDF* in the print window. |
| **Download images as PDF** | Open an image and click **⬇ PDF** (or **⬇ PDF all** for the whole set), or on the patient's **Images** tab click **⬇ PDF all** (pick a type first to include only those). A PDF file is saved straight to the computer's Downloads folder, with one A4 page per image showing the clinic, patient, file number, type, caption and date. Handy to email to a patient, insurer or specialist. |
| **Edit an image** (dentist, assistant, admin) | Open an image and click **🖌 Edit image**. Tools: **✏ Draw**, **➚ Arrow**, **▭ Box**, **◯ Circle** and **T Text** to mark the picture (6 colours, 3 thicknesses); **⛶ Crop** (drag a box, then **✓ Apply crop**); **⟲ ⟳** rotate and **⇋ ⇵** flip; **☀ brightness**, **◐ contrast** and **Negative** (useful for X-rays). **↶ Undo** (or Ctrl+Z) and **Start over** are there if you make a mistake. **💾 Save…** asks whether to **save as a new copy** (the original stays, and the edited one appears next to it with the same type, tooth, caption and visit) or **replace the original** (it cannot be brought back). Every edit is written to the activity log. PDF documents cannot be edited. |
| **Admin** | **Digitising old paper files**: main menu → **🗂 Old records** (just below Patients). Under *Whose record is it?* search for a registered patient, or, if the person is not registered, type the name written on the paper (you can link it to a patient later with **Edit details**). Choose the *Document type* (old patient card, treatment record, photo of an old X-ray film…), the *Date of the original record* and a description, then photograph each page (**📷 Photograph a page** on a phone/tablet) or select all the scanned pages at once with **Choose files…**. Pages are numbered and kept in order ("page 1 of 3"). The archive is grouped by patient and can be searched by name, file number or description. A patient who has old records gets a **🗂 Old records** button on their page. |
| **⭐ VIP patients** | VIP is set on the **patient**, when registering them (**+ New patient**) or later with **Edit patient**: turn on **⭐ VIP patient** and write a short note on **why** (e.g. *board member*, *referred by Dr Kim*, *very anxious patient*); the note is required. Every appointment of a VIP patient then gets a **gold card** with a *VIP* ribbon, a ★ before the name and the reason in italics on the Today queue, a gold ⭐ VIP pill and a highlighted row on the Appointments page and in the patient list, and a ⭐ VIP tag with the reason at the top of the visit and the patient file. Turn the switch off in **Edit patient** to remove it. |
| **🏷 Patient title** | Any patient, VIP or not, can have a short **Title**: a label such as *Staff*, *Staff family*, *Pastor*, *Board member* or *Corporate client*. Type it in the **🏷 Title** box when registering them (**+ New patient**) or later with **Edit patient** (suggestions appear as you type, or write your own). It shows as a blue 🏷 badge next to their name on the Today queue, the patient list, appointments, the patient file and the visit screen. Leave the box empty to remove it. |
| **🛡 Insurance approval during a visit** | An insurance patient in the chair has three buttons: **↩ Send to secretary for billing** (the usual end of the visit), **🛡 Send for approval today** and **📅 Send for approval another day**. **Approval today**: when the insurer must approve a treatment first, the dentist clicks **🛡 Send for approval today** and confirms the **📋 Treatment plan** and **🧾 What to charge** (filled in from the notes and saved back to them), with an optional note to the secretary. Both go to the secretary with the request. The patient moves to the **Approval** column on Today and the secretary gets an alert. The secretary contacts the insurer, then opens the visit (or clicks **🛡 Approval outcome** on the card), clicks **🛡 Send back to the dentist with the outcome** and chooses **✓ Approved** (with the approval number if any), **✕ Denied** (the reason is required) or **📅 Approval another day**. The patient goes back to the dentist's **Waiting** column with the outcome showing on the card and the visit, and the dentist gets an alert and calls them in again to continue (or to return them to the secretary for payment). The secretary can enter the insurance to be billed while the patient is with them for approval. **Approval another day**: when the approval will take time, the dentist clicks **📅 Send for approval another day** (the same treatment plan / what to charge form). The patient moves to the **Approval** column marked *📅 Approval another day*. The secretary requests the approval from the insurer and clicks **✓ End visit (approval another day)**, with an optional note such as *requested from AAR, call patient on Monday*; the patient comes back on another day once it is approved (book them with **Book appointment**, or set a **⏰ Reminder**). If the dentist should see the patient again after all, **🛡 Send back to the dentist** is there too. |
| **Insurer names** | Insurers are matched by spelling, not capitals: *aar*, *AAR* and *Aar* are the same insurer. When an insurance provider is typed, DentoSense suggests the insurers already in use and saves the spelling already used by other patients, so the totals per insurer on the *Insurance claims* and *Payments* pages add up. Existing names that differ only in capitals or spaces are merged automatically when DentoSense starts. |
| **⏰ Reminders** | The dentist (during a visit: **⏰ Remind patient**) or the secretary (**+ New reminder** on the Reminders page, **⏰ Reminder** in the patient file, or **⏰ Remind patient** on the visit) chooses when: **1 week**, **2 weeks**, **1 month**, **3 months**, **6 months**, **1 year** or **Pick a date**, plus what it is for (e.g. *Scaling recall*). The patient's open reminders show at the top of their visit. Everyone has the **Reminders** page in the menu; an orange number on it shows how many are due today or overdue. **Due now** lists patients to contact (with their phone number), **Upcoming** the ones still to come and **Done** the history. The secretary (or a dentist) clicks **✓ Done** once the patient has been contacted, with an optional outcome (e.g. *Called, booked for 12 Jan*), or **📅 Book** to book them an appointment straight away. Only the person who set a reminder, or the admin, can delete it. |
| **Missed appointments & red list** | When a booked appointment's time is up (its end time: a 14:00 appointment of 30 minutes at 14:30) and the patient has not been marked as arrived, DentoSense marks it **Missed** by itself (within about 20 seconds, and everyone sees an update). The front desk can also mark it earlier with **✕ Missed**. If the patient then turns up late, check them in as usual: DentoSense offers their missed booking (*Use the 09:00 appointment (mark arrived)*), or open the appointment and click **✓ Arrived late: check in**. They stay red-listed until the dentist calls them in (or approves a new booking for them). Bookings made before this update are not marked automatically. The patient is then **⛔ Red-listed**: a dark red tag on lists and queue cards and a red banner on their file. While red-listed, a booking made by the front desk is saved as **Awaiting approval**: it holds the time slot but is not confirmed. The dentist (or any dentist, if none was chosen) sees it at the top of **Today** under *Bookings waiting for your approval* and on the Appointments page, and gets a 🔔 alert; they click **✓ Approve** or **Decline**. Approving a booking also takes the patient off the red list. A dentist or the admin booking the patient themselves needs no approval. A red-listed patient who turns up can still be checked in. The patient comes off the red list automatically when they next attend (are called into the chair), or a dentist/admin clicks **Remove from red list** on their file. |
| **Insurance claims** (admin and secretary) | The **Payments** page also lists **🛡 Insurance to be claimed** for everyone who sees Payments (read only): every amount insurers still owe, totals per insurer and how many days each has been waiting. Clearing and rejecting is done by the admin or the secretary: Main menu → **🛡 Insurance claims**. **Waiting to be cleared** lists every amount insurers still owe, with how many days it has been waiting (red after 30 days) and totals per insurer. Click an insurer's total to show only their claims. When the insurer pays, click **✓ Cleared** and enter the date and remittance number. If the insurer refuses, click **Rejected** and give the reason: the amount moves onto the patient's own bill, so the front desk can collect it. The **Cleared** and **Rejected** tabs keep the history. |
| **Printable visit report** | For the patient, a referral or the paper file. On the visit screen click **🖨 Print report** (or **🖨 Print** next to any visit in the patient file, *Visits* tab). The report has the clinic name, the patient (name, file no., age, sex, phone), the visit date and dentist, allergies and medical conditions in red, then the chief complaint, examination, investigations, diagnosis, treatment plan, treatment done, medication, next appointment and patient notes, with lines for the dentist's signature, date and clinic stamp. **Nothing about billing is printed**: no *Billing: what to charge*, costs, payments, amounts of insurance to be billed or limits. If the visit has photos or X-rays you can choose *Report only* or *Report with photos*. The browser's print window opens: choose a printer, or *Save as PDF* to send it by email. Dentists, the admin, assistants and the **secretary** see this button (the secretary can print the report even though they cannot read the notes on screen; each print by the secretary is written to the activity log). |
| **Already billed / No bill** | Some visits have nothing to charge: the treatment was **already billed** on an earlier visit (e.g. a braces plan or a course of treatment), or the visit is free (**no bill**, e.g. a review). Under *Bill & payment* on the visit, instead of entering an amount, click **🧾 Already billed** or **No bill** and write the **reason** (required, e.g. *billed 12 Dec with the braces plan* or *review visit, free of charge*). This works for cash patients (the dentist chooses it, while the patient is in the chair; the patient can then be returned to the front desk without a cost) and insurance patients (the front desk chooses it instead of entering the insurance to be billed). It shows on the visit and in the patient file; **undo** removes it while the visit is still open, and entering an amount replaces it. A balance the patient still owes from before can still be paid on such a visit. |
| **Nothing paid (0)** | When a patient pays nothing this time (for example they will pay next visit, or the treatment is free), type **0** in *Amount paid*. A required **Why nothing was paid** box appears; the reason is saved at the front of the payment note ("Nothing paid: Will pay next visit"). The visit then shows *Nothing paid today* instead of *Not paid yet*, and the balance owed does not change. Works on the visit's *Bill & payment* and on **+ Payment** in the patient file. |
| **Payment master** | A built-in account, username **paymaster**, with a **fixed password** that is part of the program: nobody can see it, and the administrator cannot reset it, change it, deactivate it or create a second one (on *Staff & roles* it shows **🔒 Built in**). It is the only account that can **change a payment amount**, **remove a payment** and **add payments** (on the *Payments* page or from a patient file). It sees patients and payments only, nothing clinical. The administrator no longer corrects or deletes payments. |
| **Insurance: Already billed / Already paid** | An amount billed to an insurer shows as **🛡 Already billed** everywhere (the visit, the patient file, the balance summary, the Payments page) until someone clicks **✓ Cleared** for it on the **Insurance claims** page when the insurer pays. From then on it shows as **🛡 Already paid** (with the date) everywhere. The Insurance claims tabs are *Already billed*, *Already paid* and *Rejected*. |
| **Payments page** | Shows everything received today (or yesterday, this month, any dates) with totals per payment option, which is handy for cashing up at the end of the day. Payments themselves are entered on the visit. Only the **payment master** can correct or delete payments (with **Correct** and **✕** on the payment lists) or add one for any patient (**+ Record a payment**). **By dentist** shows how much each dentist brought in over the chosen dates; click a dentist to see only their payments (the totals above then count just theirs), and **Show all dentists** to go back. A payment taken on a visit counts for that visit's dentist. A payment made later from the patient file (for example a part payment) counts for the dentist of the patient's last visit, unless another dentist (or *No dentist*) is chosen in the payment form. The payment lists also have a **Dentist** column. Below it, **Balances still owed** lists every patient who still owes money, largest first, with their phone number. |
| **Appointments** | Day-by-day list of **all** dentists' appointments. **Book appointment** from the patient file or this page. **Edit** an appointment to change its time, mark it *Cancelled* / *No-show*, or delete it. A dentist **can't be double-booked**: a booking that overlaps another active appointment of the same dentist is refused (back-to-back is fine; cancelled and no-show slots are free again). |
| **Admin** (payments) | Main menu → **Payments** → **Payment options**: add options (e.g. *M-Pesa*, *NHIF*), rename, reorder (↑ ↓), hide or delete them, and set the currency shown before amounts. An option that has been used can't be deleted, only hidden, so past payments keep their meaning. Only the admin can **Correct** or delete a recorded payment, and every change is written to the activity log. |
| **Admin** | Runs the clinic, but is **not a dentist**: can't write visit notes or doctor's notes (can read them), and can't be chosen as an appointment's dentist. Manages staff, sees the **Activity log** (every login and change), creates backups, and is the only one who can delete patients. If the owner also treats patients, give them a second, *Dentist* account for clinical work. |

Images are grouped by date and can be filtered by type. Click one to view it full-screen: click the image to zoom, use the ← → keys to move between images, and download it from there.

---

## 5. Roles and permissions

| Can… | Admin | Dentist | Secretary | Assistant |
|---|:-:|:-:|:-:|:-:|
| View patients | ✓ | ✓ | ✓ | ✓ |
| Register / edit patient details | ✓ | ✓ | ✓ | |
| Read clinical visit notes | ✓ | ✓ | | ✓ |
| Write visit notes | | ✓ | | |
| Read doctor's notes | ✓ | ✓ | | ✓ |
| Write doctor's notes (edit/delete only your own) | | ✓ | | |
| View, print and download photos / X-rays (incl. as PDF) | ✓ | ✓ | ✓ | ✓ |
| Upload or edit photos / X-rays | ✓ | ✓ | | ✓ |
| Delete photos / X-rays | ✓ | ✓ | | |
| View old paper records | ✓ | ✓ | | ✓ |
| Upload / edit / delete old paper records | ✓ | | | |
| Book appointments, check patients in (mark arrived) | ✓ | ✓ | ✓ | |
| Call a patient in, return them to the secretary | | ✓ | | |
| End the visit (after payment) | ✓ | | ✓ | |
| View payments | ✓ | ✓ | ✓ | |
| Set / correct a treatment cost: **cash / other** patients | ✓ | ✓ | | |
| Set / correct a treatment cost: **insurance** patients (insurance claims) | ✓ | | ✓ | |
| Insurance claims page: clear / reject claims | ✓ | | ✓ | |
| Record an amount paid (full or part payment) | ✓ | | ✓ | |
| Edit payment options & currency | ✓ | | | |
| Correct, delete or add any payment | only the built-in **payment master** account | | | |
| Delete patients | ✓ | ✓ | | |
| Delete visit notes | ✓ | | | |
| Print visit reports | ✓ | ✓ | ✓ | ✓ |
| Manage staff accounts | ✓ | | | |
| Activity log, backups | ✓ | | | |

The **server** enforces these permissions, not just the screen. Even if someone tampered with their browser, the server would still refuse the action. To change what a role can do, edit the `ROLES` list near the top of `server.js`.

When an admin changes someone's role, resets their password or deactivates them, that person is logged out on every device immediately.

---

## 6. Backups and moving to a new computer

All the data is in the server's **`data` folder**:

```
data\dentosense.db        ← all records
data\uploads\<patient>\   ← all photos and X-rays
data\backups\daily\       ← automatic copy of the database, once a day (last 30 kept)
data\backups\full\        ← "Create full backup now" (database + all images)
```

- **Every week**: as admin, go to **Settings & network → Create full backup now**, then copy the newest `data\backups\full\full-…` folder to a USB drive or external disk **that is kept away from the clinic**. A backup sitting on the same laptop does not help if that laptop is stolen or dies.
- To write backups straight to an external drive, set `"backupDir": "E:\\DentoSenseBackups"` in `config.json`.
- **Moving to a new server computer**: stop DentoSense on the old one (close the black window), copy the whole DentoSense folder (including `data`) to the new one, then run `Start DentoSense.bat` and `Allow-Network-Access.bat` there.
- **Restoring a backup**: stop DentoSense, rename `data` to `data-old`, create a new `data` folder, copy `dentosense.db` and the `uploads` folder from the backup into it, then start DentoSense.

**Privacy**: this is medical data. Turn on BitLocker drive encryption on the server (Windows Pro: *Settings → Privacy & security → Device encryption / BitLocker*), give it a Windows password, and do not share the Wi-Fi password with patients. Use a separate guest network for them if possible.

---

## 7. Troubleshooting

| Problem | Fix |
|---|---|
| Other devices can't open the address | 1) Is the black window open on the server? 2) Run `Allow-Network-Access.bat` on the server. 3) Are both devices on the same network? 4) Did the server's IP address change? Check its black window. |
| Black window says "Node.js was not found" | Use the package built by `tools\make-portable.ps1`; it contains `runtime\node.exe`. |
| Black window says "already running" | DentoSense is already open, maybe minimised. It just opens the browser. |
| Red "Lost connection" banner | The server computer is asleep, off, or the black window was closed. It reconnects by itself once the server is back. |
| Forgot a password | The admin resets it under **Staff & roles → Edit**. |
| Admin forgot their own password | Ask another admin. If there is none, contact the developer, who can reset it in the database. Tip: create two admin accounts. |
| Need a different port than 3000 | Change `"port"` in `config.json`, and change `localport=3000` in `Allow-Network-Access.bat` to match. |
| Photo button doesn't open the camera on a laptop | That is expected, because laptop browsers open a file picker. Use a tablet or phone for photos, or save the picture from the camera app and use **Choose files…**. |

---

## 8. For developers: how it is built

**Design goals**: no installation, no internet, no third-party packages to break, data on the clinic's own disk.

| Piece | Choice | Why |
|---|---|---|
| Server | `server.js`, plain Node.js `http` module | One file, no dependencies, so nothing needs `npm install` |
| Database | SQLite through Node's **built-in** `node:sqlite` (Node 22.13+) | A single file on disk, reliable, needs no database server. WAL mode allows simultaneous readers. |
| Images | Saved as plain files in `data/uploads/<patientId>/` | Easy to back up and open outside the app; the database stores only the details about each file |
| Frontend | `public/` — vanilla HTML/CSS/JS single-page app | No build step; any modern browser works, including tablets |
| Live updates | **Server-Sent Events** (`/api/events`) | Each change calls `broadcast()`; browsers re-fetch the screen they are on. Built into browsers, and reconnects automatically. |
| Auth | Per-user accounts, scrypt-hashed passwords, random session token in an HttpOnly + SameSite=Strict cookie | Standard and safe; sessions last 12 h (`sessionHours`) |
| Permissions | `ROLES` map in `server.js`; every API route declares the permission it needs | Enforced on the server |
| Safety | Custom `X-DS` header required on every change (blocks cross-site request forgery), strict Content-Security-Policy, all output HTML-escaped, upload type allow-list (no SVG/HTML), login throttling, path-traversal checks | |
| Audit | `audit_log` table written on every login/change; *Activity log* page | Accountability for medical records |
| Packaging | `tools/make-portable.ps1` copies `node.exe` into `runtime/`; `Start DentoSense.bat` prefers it | Copy the folder and it runs |

**Files**

```
server.js                 API, database schema, permissions, live updates, backups
public/index.html         page shell
public/app.js             all screens (dashboard, patients, portal, appointments, staff, log, settings)
public/styles.css         look & feel
config.json               clinic name, port, data/backup folders
Start DentoSense.bat      launcher (uses runtime\node.exe if present)
Allow-Network-Access.bat  opens the firewall for the LAN (once, as admin)
Add-To-Startup.bat        auto-start on login
tools/make-portable.ps1   builds dist\DentoSense + zip with Node bundled
tests/smoke.js            end-to-end test of the whole workflow and permissions
```

**Data model**: `users`, `sessions`, `patients`, `visits`, `doctor_notes`, `images` (clinical photos, in `data/uploads/<patientId>/`), `charges` (treatment costs) + `payments` + `payment_methods` + `settings` (balance = costs − payments) (amounts stored as whole cents so totals never round wrongly), `old_records` (old paper records archive, files in `data/uploads/records/`; `patient_id` is empty until a record is linked to a registered patient), `appointments`, `audit_log`. Deleting a patient cascades to their visits, images, old records and appointments, and removes their files.

**Running and testing**

```powershell
node server.js          # http://localhost:3000
node tests/smoke.js     # starts a throwaway server and checks setup, roles, registration,
                        # check-in, uploads, permissions, live events, deactivation, backups, deletion
```

**Ideas for later**: printed receipts, a dental chart (odontogram) on the visit note, SMS appointment reminders (would need internet), patient-facing login so patients can see their own images, DICOM X-ray viewer, HTTPS on the LAN.
