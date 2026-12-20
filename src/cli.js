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
  try {
    const url = new URL(rawUrl);
    const taskId = url.searchParams.get("taskid");
    if (taskId) return `task-${safeFilename(taskId)}.mht`;
    const segment = url.pathname.split("/").filter(Boolean).at(-1) || "page";
    return `${safeFilename(segment)}-${Date.now()}.mht`;
  } catch {
    return `page-${Date.now()}.mht`;
  }
}

async function main() {
  console.log("\nTaskArchive — archivage MHTML local\n");
  console.log("Les pages et cookies restent sur votre ordinateur. Ne partagez pas le profil Chromium.\n");

  const startUrl = (await rl.question("URL de départ du portail : ")).trim();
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
    await rl.question("Quand le portail est prêt, appuyez sur Entrée ici... ");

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
        await page.goto(taskUrl.href, { waitUntil: "domcontentloaded", timeout: 60000 });
        await rl.question("Vérifiez que la page est chargée dans Chromium, puis appuyez sur Entrée pour capturer... ");

        const session = await context.newCDPSession(page);
        const snapshot = await session.send("Page.captureSnapshot", { format: "mhtml" });
        await session.detach();

        let filename = filenameFromUrl(taskUrl.href);
        const targetPath = path.join(archivesPath, filename);

        // Avoid overwriting an existing archive.
        try {
          await writeFile(targetPath, snapshot.data, { flag: "wx" });
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
          filename = filename.replace(/\.mht$/, `-${Date.now()}.mht`);
          await writeFile(path.join(archivesPath, filename), snapshot.data, { flag: "wx" });
        }

        console.log(`Archive créée : archives/${filename}`);
      } catch (error) {
        console.error(`Capture échouée : ${error.message}`);
      }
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
