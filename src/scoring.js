import { MIN_TASK_AMOUNT_EUR, evaluateTaskAmountEligibility } from "../cloud/itinerary.js";

const GEOCODING_ENDPOINT = "https://api-adresse.data.gouv.fr/search/";

export async function geocodePostcode(postcode) {
  if (!postcode) return null;
  const response = await fetch(`${GEOCODING_ENDPOINT}?q=${encodeURIComponent(postcode)}&type=municipality&limit=1`, {
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new Error(`Geocoding indisponible (HTTP ${response.status})`);
  const data = await response.json();
  const coordinates = data.features?.[0]?.geometry?.coordinates;
  return coordinates ? { longitude: coordinates[0], latitude: coordinates[1] } : null;
}

export function haversineKm(from, to) {
  if (!from || !to) return null;
  const radians = (degrees) => degrees * Math.PI / 180;
  const dLat = radians(to.latitude - from.latitude);
  const dLon = radians(to.longitude - from.longitude);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(radians(from.latitude)) * Math.cos(radians(to.latitude)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function scoreMission(mission, distanceKm, settings = {}) {
  const amountCheck = evaluateTaskAmountEligibility(mission.amountEUR);
  const amount = amountCheck.amountEUR;
  const duration = (mission.durationHours === null || mission.durationHours === undefined || mission.durationHours === "") ? NaN : Number(mission.durationHours);
  const distValid = distanceKm !== null && distanceKm !== undefined && Number.isFinite(distanceKm) && distanceKm >= 0;
  const roadFactor = settings.roadDistanceFactor ?? 1.3;
  if (amountCheck.excludedBelowMinimum) {
    return {
      ...mission,
      distanceKm: distValid ? Math.round(distanceKm * roadFactor * 10) / 10 : null,
      roundTripKm: null,
      estimatedTravelHours: null,
      estimatedTravelCostEUR: null,
      netEUR: null,
      effectiveHourlyEUR: null,
      score: null,
      rankLabel: `Exclue (< ${MIN_TASK_AMOUNT_EUR} €)`,
      excluded: true,
      missingFields: [],
      exclusionReason: amountCheck.reason
    };
  }
  const valid = amountCheck.eligible && Number.isFinite(duration) && duration > 0 && distValid;
  if (!valid) {
    const missingFields = [];
    const reasons = [];
    if (!amountCheck.eligible) {
      missingFields.push("rémunération");
      reasons.push(amountCheck.reason);
    }
    if (!Number.isFinite(duration) || duration <= 0) {
      missingFields.push("durée");
      reasons.push("Durée absente ou nulle");
    }
    if (!distValid) {
      missingFields.push(mission.postcode ? "distance" : "code postal");
      reasons.push(mission.postcode ? "Adresse/code postal non géocodé" : "Code postal absent");
    }
    return {
      ...mission,
      distanceKm: distValid ? Math.round(distanceKm * roadFactor * 10) / 10 : null,
      roundTripKm: null,
      estimatedTravelHours: null,
      estimatedTravelCostEUR: null,
      netEUR: null,
      effectiveHourlyEUR: null,
      score: null,
      rankLabel: "Données insuffisantes",
      excluded: false,
      missingFields,
      exclusionReason: reasons.join(" · ")
    };
  }

  const oneWayRoadKm = distanceKm * roadFactor;
  const roundTripKm = oneWayRoadKm * 2;
  const speed = settings.averageSpeedKmh ?? 60;
  const travelHours = roundTripKm / Math.max(1, speed);
  const travelCost = roundTripKm * (settings.costPerKmEUR ?? 0.35);
  const urssafRatePercent = Math.max(0, Math.min(100, Number(settings.urssafRatePercent ?? 21.2)));
  const estimatedUrssafEUR = Math.round(amount * urssafRatePercent) / 100;
  const net = amount - travelCost - estimatedUrssafEUR;
  const totalHours = duration + travelHours;
  const hourly = net / totalHours;
  const minimum = settings.minimumHourlyEUR ?? 20;
  const maxDistance = settings.maximumDistanceKm ?? 100;
  const rankLabel = distanceKm > maxDistance ? "Trop éloignée"
    : hourly < minimum ? "Peu rentable"
      : hourly >= minimum * 1.5 ? "Très rentable" : "À considérer";
  const score = Math.round(Math.max(0, hourly) * 2 - distanceKm * 0.15);
  return {
    ...mission,
    distanceKm: Math.round(distanceKm * 10) / 10,
    roundTripKm: Math.round(roundTripKm * 10) / 10,
    estimatedTravelHours: Math.round(travelHours * 100) / 100,
    estimatedTravelCostEUR: Math.round(travelCost * 100) / 100,
    estimatedUrssafEUR,
    netEUR: Math.round(net * 100) / 100,
    effectiveHourlyEUR: Math.round(hourly * 100) / 100,
    score,
    rankLabel,
    excluded: false,
    missingFields: [],
    exclusionReason: null
  };
}

export async function rankMissions(missions, settings) {
  const base = settings.homeCoordinates;
  const postcodeCache = new Map();
  const scored = await Promise.all(missions.map(async (mission) => {
    if (!base || !mission.postcode) return scoreMission(mission, null, settings);
    try {
      if (!postcodeCache.has(mission.postcode)) {
        postcodeCache.set(mission.postcode, geocodePostcode(mission.postcode));
      }
      const coordinates = await postcodeCache.get(mission.postcode);
      return scoreMission(mission, haversineKm(base, coordinates), settings);
    } catch (error) {
      return { ...scoreMission(mission, null, settings), geocodingError: error.message };
    }
  }));
  return scored.sort((a, b) => {
    if (a.score === null) return 1;
    if (b.score === null) return -1;
    return b.score - a.score;
  });
}
