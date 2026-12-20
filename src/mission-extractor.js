const MONTHS = {
  jan: 0, january: 0, janvier: 0, feb: 1, february: 1, fevrier: 1, "février": 1,
  mar: 2, march: 2, mars: 2, apr: 3, april: 3, avril: 3, may: 4, mai: 4,
  jun: 5, june: 5, juin: 5, jul: 6, july: 6, juillet: 6, aug: 7, august: 7, aout: 7, "août": 7,
  sep: 8, september: 8, septembre: 8, oct: 9, october: 9, octobre: 9,
  nov: 10, november: 10, novembre: 10, dec: 11, december: 11, decembre: 11, "décembre": 11
};

function parseDate(text) {
  const match = text.match(/\b(\d{1,2})\s+([\p{L}]+)\s+(\d{4})\s+(\d{1,2}):(\d{2})\b/u);
  if (!match) return null;
  const month = MONTHS[match[2].toLocaleLowerCase("fr-FR")];
  if (month === undefined) return null;
  const date = new Date(Number(match[3]), month, Number(match[1]), Number(match[4]), Number(match[5]));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function parseDuration(text) {
  const match = text.match(/\bDuration\s+(\d{1,2}):(\d{2})\b/i);
  if (!match) return null;
  return Number(match[1]) + Number(match[2]) / 60;
}

function parseAmount(text) {
  const match = text.match(/€\s?(\d+(?:[.,]\d{2})?)/);
  return match ? Number(match[1].replace(",", ".")) : null;
}

function parsePostcode(text) {
  const matches = text.match(/\b\d{5}\b/g);
  return matches?.at(-1) ?? null;
}

export function extractMissions(pageData) {
  const seen = new Set();
  return pageData.flatMap((card) => {
    const taskId = card.url ? new URL(card.url).searchParams.get("taskid") : null;
    if (!taskId || seen.has(taskId)) return [];
    seen.add(taskId);
    const text = String(card.text ?? "").replace(/\s+/g, " ").trim();
    return [{
      taskId,
      url: card.url,
      title: (text.match(/Montage de meubles IKEA/i)?.[0] ?? "Mission de montage"),
      scheduledAt: parseDate(text),
      durationHours: parseDuration(text),
      amountEUR: parseAmount(text),
      postcode: parsePostcode(text),
      rawText: text
    }];
  });
}

export function collectMissionCards() {
  const anchors = [...document.querySelectorAll('a[href*="taskid="]')];
  return anchors.map((anchor) => {
    let card = anchor.closest(".test_task_card2");
    if (!card) {
      let parent = anchor.parentElement;
      for (let depth = 0; parent && depth < 8; depth += 1, parent = parent.parentElement) {
        if (parent.querySelector(".paym") && parent.querySelector('[id*="datetime"]')) {
          card = parent;
          break;
        }
      }
    }
    return { url: anchor.href, text: card?.innerText ?? anchor.parentElement?.innerText ?? "" };
  }).filter((entry) => {
    try {
      const url = new URL(entry.url);
      return url.origin === location.origin && url.searchParams.has("taskid");
    } catch {
      return false;
    }
  });
}
