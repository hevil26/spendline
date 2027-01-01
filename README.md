# Spendline

Spendline is a small spending tracker in a single HTML file, made to show where your salary goes before it runs out.

<p align="center">
  <a href="https://github.com/hevil26/spendline/releases/latest/download/Spendline.html"><img src="docs/download.png" width="360" alt="Download"></a>&nbsp;&nbsp;
  <a href="https://hevil26.github.io/spendline/"><img src="docs/web.png" width="360" alt="Use it in your browser"></a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-dark.png">
  <img src="docs/screenshot-light.png" alt="Spendline with four weeks of entries: a form for adding a spend, a note that the salary ran out on the 20th, and a chart showing that food delivery took more than rent">
</picture>

<sub>The numbers in the screenshot are made up.</sub>

## Why

Your salary is gone by the 20th, and you are not sure where it went. Add each spend as it happens. After four weeks, one glance can tell you, for example, that food delivery took more than rent.

## Get started

**In your browser:** open [hevil26.github.io/spendline](https://hevil26.github.io/spendline/) and start. After the first visit it also works without the internet.

**Or download it:**

1. Download `Spendline.html`. On GitHub, open the file, then use the "Download raw file" button.
2. Double-click the downloaded file. It opens in your browser. It is tested in Edge and Chrome on Windows.
3. Enter the day your salary arrives. You can also enter your salary.
4. Type an amount, pick a category and press Enter.

There is nothing to install.

<details>
<summary><b>Where your entries are kept</b></summary>

<br>

- Both versions keep your entries inside your browser on that PC and never send them anywhere.
- The browser version goes online only to load Spendline itself.
- The downloaded file and the browser version keep separate entries. Use Export backup in one, then Restore backup in the other, to move them.
- Clearing browsing data erases your entries, so export a backup now and then.

</details>

## Features

- Quick entry: amount, category, optional note and date. Entries can be edited or deleted.
- Your own categories, each with an optional monthly limit.
- A chart of spending by category, with months that run from one payday to the next.
- What is left of your salary and, when there is enough to go on, when it will run out at this pace.
- Optional automatic bills that repeat every month, added when you have the app open.
- Spreadsheet export (CSV).
- Backup and restore.

## Your data

- It stays in that browser on that PC.
- The app does not use the internet. It has no accounts and no tracking.
- Use the same browser each time. Another browser will not show your entries.
- Clearing browsing data erases your entries, so export a backup often.

## Good to know

- Amounts are in rupees.
- One salary and one set of limits apply to every month, past months too.
- There is no phone sync and no bank import.

## For developers

The whole app is one HTML file, `Spendline.html`, with no libraries and no build step.

To run the test you need Node.js 22 or newer, plus Edge or Chrome installed in the default Windows location.

```
node tests/spendline.test.mjs
node tests/spendline.test.mjs chrome
```

It drives a real browser with the network off and checks entry, totals, limits, pay months, automatic bills, export, backup and restore.
