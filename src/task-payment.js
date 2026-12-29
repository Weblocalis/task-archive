// Standalone so the dashboard can reuse this parser for local MHT files.
// The advertised payment already includes the bonus. Never add it to amountEUR.
export function readTaskPayment(text, detail = false) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  const taskId = clean.match(/Task n[°º]\s*(\d+)\b/i)?.[1];
  const payment = clean.match(/Paiement[^€]{0,300}€\s*(\d+(?:[.,]\d{1,2})?)(?![\d.,])/i);
  const amountEUR = payment ? Number(payment[1].replace(",", ".")) : null;
  const bonus = clean.match(/\bprime de\s*(?:€\s*(\d+(?:[.,]\d{1,2})?)|(\d+(?:[.,]\d{1,2})?)\s*€)/i);
  let bonusEUR = null;
  if (bonus) {
    bonusEUR = Number((bonus[1] || bonus[2]).replace(",", "."));
  } else if (detail && taskId && payment && /Demander (?:cette|la) Task/i.test(clean) && !/\bprime\b/i.test(clean)) {
    bonusEUR = 0;
  }
  return { taskId, amountEUR, bonusEUR };
}

export function validBonus(mission) {
  const { bonusEUR, amountEUR } = mission;
  return Number.isFinite(bonusEUR) && bonusEUR >= 0 && Number.isFinite(amountEUR) && bonusEUR <= amountEUR;
}
