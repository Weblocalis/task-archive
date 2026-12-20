import { chromium } from "playwright";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const rl = readline.createInterface({ input, output });
const profilePath = path.resolve(".task-archive-profile");
const archivesPath = path.resolve("archives");

function safeFilename(value) {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100) || "task";
}

function filenameFromUrl(rawUrl) {
  const url = new URL(rawUrl);
  const taskId = url.searchParams.get("taskid");
  if (taskId) return `task-${safeFilename(taskId)}.mht`;
  const segment = url.pathname.split("/").filter(Boolean).at(-1) || "page";
  return `${safeFilename(segment)}-${Date.now()}.mht`;
}

async function saveCurrentPage(context, page, taskUrl) {
  await page.goto(taskUrl, { waitUntil: "domcontentloaded", timeout: 60000 });

  // Give client-rendered pages a chance to finish updating. If networkidle
  // is never reached (long polling, analytics, etc.), continue after timeout.
  try {
    await page.waitForLoadState("networkidle", { timeout: 15000 });
  } catch {
    // Expected on some dynamic portals.
  }
  await page.waitForTimeout(1200);

  const session = await context.newCDPSession(page);
  let snapshot;
  try {
    snapshot = await session.send("Page.captureSnapshot", { format: "mhtml" });
  } finally {
    await session.detach();
  }

  let filename = filenameFromUrl(taskUrl);
  let targetPath = path.join(archivesPath, filename);

  try {
    await writeFile(targetPath, snapshot.data, { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    filename = filename.replace(/\.mht$/, `-${Date.now()}.mht`);
    targetPath = path.join(archivesPath, filename);
    await writeFile(targetPath, snapshot.data, { flag: "wx" });
  }

  console.log(`Archive créée : archives/${filename}`);
}

async function main() {
  console.log("\nTaskArchive — archivage MHTML local\n");
  console.log("Les pages et cookies restent sur votre ordinateur. Ne partagez pas le profil Chromium.\n");

  const startUrl = (await rl.question("URL de départ du portail (plateforme/tasks) : ")).trim();
  if (!startUrl) {
    console.error("URL obligatoire.");
    process.exitCode = 1;
    return;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(startUrl);
    if (!["http:", "https:"].includes(parsedUrl.protocol)) throw new Error();
  } catch {
    console.error("URL invalide. Une URL HTTP ou HTTPS est attendue.");
    process.exitCode = 1;
    return;
  }

  await mkdir(archivesPath, { recursive: true });

  const context = await chromium.launchPersistentContext(profilePath, {
    headless: false,
    viewport: { width: 1440, height: 900 }
  });

  try {
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(parsedUrl.href, { waitUntil: "domcontentloaded", timeout: 60000 });

    console.log("\nNaviguez dans Chromium et connectez-vous si nécessaire.");
    await rl.question("Lorsque la plateforme avec les tasks est affichée, appuyez sur Entrée... ");

    const mode = (await rl.question(
      "\nMode d'archivage :\n  1. Capturer automatiquement les liens taskid de cette page\n  2. Saisir les URLs des tasks une par une\nChoix [1] : "
    )).trim() || "1";

    if (mode === "1") {
      const taskUrls = await page.evaluate(() => {
        const found = [...document.querySelectorAll('a[href*="taskid="]')]
          .map((anchor) => anchor.href)
          .filter((href) => {
            try {
              const url = new URL(href);
              return url.origin === location.origin && url.searchParams.has("taskid");
            } catch {
              return false;
            }
          });
        return [...new Set(found)];
      });

      if (taskUrls.length === 0) {
        console.log("Aucun lien avec un paramètre taskid détecté sur la page courante.");
        console.log("Essayez le mode 2, ou ouvrez la page plateforme contenant la liste des tasks.");
      } else {
        console.log(`\n${taskUrls.length} lien(s) task détecté(s). Archivage en cours...\n`);
        let success = 0;
        for (let index = 0; index < taskUrls.length; index += 1) {
          const taskUrl = taskUrls[index];
          console.log(`[${index + 1}/${taskUrls.length}] ${taskUrl}`);
          try {
            await saveCurrentPage(context, page, taskUrl);
            success += 1;
          } catch (error) {
            console.error(`Échec de cette task : ${error.message}`);
          }
        }
        console.log(`\nTerminé : ${success}/${taskUrls.length} archive(s) créée(s).`);
      }
    } else if (mode === "2") {
      while (true) {
        const rawTaskUrl = (await rl.question("\nURL de la page task (Entrée pour quitter) : ")).trim();
        if (!rawTaskUrl) break;

        let taskUrl;
        try {
          taskUrl = new URL(rawTaskUrl);
          if (!["http:", "https:"].includes(taskUrl.protocol)) throw new Error();
        } catch {
          console.error("URL invalide, réessayez.");
          continue;
        }

        try {
          await saveCurrentPage(context, page, taskUrl.href);
        } catch (error) {
          console.error(`Capture échouée : ${error.message}`);
        }
      }
    } else {
      console.log("Choix non reconnu.");
    }
  } finally {
    await context.close();
    rl.close();
  }

  console.log("\nSession terminée. Les archives sont dans le dossier archives/.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
  rl.close();
});
