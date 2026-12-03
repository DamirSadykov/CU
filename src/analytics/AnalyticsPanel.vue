<script setup lang="ts">
import { ref, watch, onMounted, onUnmounted, computed, nextTick } from "vue";
import { useI18n } from "vue-i18n";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import ProjectLabel from "../kernel/ProjectLabel.vue";
import { useProjectLinks } from "./projectLinks";
import { fmtDateTime, fmtDay } from "../kernel/dateFormat";
import { chartTooltip, onThemeChange, themeColor } from "../kernel/cssVar";
import {
  Chart,
  BarController,
  BarElement,
  DoughnutController,
  ArcElement,
  CategoryScale,
  LinearScale,
  Tooltip,
} from "chart.js";

Chart.register(
  BarController,
  BarElement,
  DoughnutController,
  ArcElement,
  CategoryScale,
  LinearScale,
  Tooltip,
);

const { t, locale } = useI18n();

const props = defineProps<{ active: boolean }>();

interface DailyPoint {
  date: string;
  input: number;
  output: number;
  cache_create: number;
  cache_read: number;
  total_tokens: number;
  cost: number;
}
type ProviderId = "anthropic" | "openai" | "gemini" | "glm";
type ChartProviderId = ProviderId | "other";
interface DailyProviderPoint {
  date: string;
  provider: string;
  total_tokens: number;
  cost: number;
}
interface ModelUsage {
  model: string;
  total_tokens: number;
  cost: number;
  messages: number;
}
interface ProjectUsage {
  project: string | null;
  total_tokens: number;
  cost: number;
  messages: number;
  sessions: number;
}
interface SessionUsage {
  session_id: string;
  project: string | null;
  start: string;
  end: string;
  total_tokens: number;
  cost: number;
  messages: number;
}
interface HeatCell {
  weekday: number;
  hour: number;
  total_tokens: number;
  cost: number;
}
interface Totals {
  input: number;
  output: number;
  cache_create: number;
  cache_read: number;
  total_tokens: number;
  cost: number;
  messages: number;
  sessions: number;
  cache_hit_ratio: number; // 0..1
  cache_savings_usd: number; // can be < 0
}
interface Analytics {
  daily: DailyPoint[];
  daily_by_provider: DailyProviderPoint[];
  by_model: ModelUsage[];
  by_project: ProjectUsage[];
  anomalies: SessionUsage[];
  heatmap: HeatCell[];
  totals: Totals;
}
interface PeriodCompare {
  current: Totals;
  previous: Totals;
}

type Metric = "tokens" | "cost";

const rangeDays = ref(7);
const metric = ref<Metric>("cost");
const loading = ref(false);
const error = ref("");
const data = ref<Analytics | null>(null);
const compare = ref<PeriodCompare | null>(null);
const selectedProviders = ref<Set<ProviderId>>(new Set());

const PROVIDERS: { id: ProviderId; label: string; color: string }[] = [
  { id: "anthropic", label: "analyticsProviderClaude", color: "#d97757" },
  { id: "openai", label: "analyticsProviderOpenAI", color: "#10a37f" },
  { id: "gemini", label: "analyticsProviderGemini", color: "#4285f4" },
  { id: "glm", label: "analyticsProviderGlm", color: "#7c6ee6" },
];
const CHART_PROVIDERS: { id: ChartProviderId; label: string; color: string }[] = [
  ...PROVIDERS,
  { id: "other", label: "analyticsProviderOther", color: "#8f96a3" },
];

function toggleProvider(id: ProviderId) {
  const next = new Set(selectedProviders.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selectedProviders.value = next.size === PROVIDERS.length ? new Set() : next;
}

function selectAllProviders() {
  selectedProviders.value = new Set();
}

function providerArgs(): ProviderId[] | null {
  return selectedProviders.value.size ? [...selectedProviders.value] : null;
}

const dailyCanvas = ref<HTMLCanvasElement | null>(null);
const modelCanvas = ref<HTMLCanvasElement | null>(null);
let dailyChart: Chart | null = null;
let modelChart: Chart | null = null;

// --- formatting ---
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(n >= 10_000 ? 0 : 1) + "K";
  return String(n);
}
function fmtCost(n: number): string {
  return "$" + n.toFixed(2);
}
function fmtMetric(tokens: number, cost: number): string {
  return metric.value === "cost" ? fmtCost(cost) : fmtTokens(tokens);
}
function metricVal(tokens: number, cost: number): number {
  return metric.value === "cost" ? cost : tokens;
}

// "claude-opus-4-7" → "Opus 4.7", "gpt-5.6-sol" → "Sol 5.6".
function modelLabel(m: string): string {
  const lower = m.toLowerCase();
  const openAi = lower.match(/gpt-(\d+(?:\.\d+)?)-(sol|terra|luna)/);
  if (openAi) {
    const family = openAi[2][0].toUpperCase() + openAi[2].slice(1);
    return `${family} ${openAi[1]}`;
  }
  const codex = lower.match(/gpt-(\d+(?:\.\d+)?)-codex/);
  if (codex) return `Codex ${codex[1]}`;
  const gpt = lower.match(/gpt-(\d+(?:\.\d+)?)/);
  if (gpt) return `GPT ${gpt[1]}`;
  const glm = lower.match(/glm-(\d+(?:\.\d+)?)(?:-(flashx|flash|air))?/);
  if (glm) {
    const suffix = glm[2] ? ` ${glm[2][0].toUpperCase()}${glm[2].slice(1)}` : "";
    return `GLM ${glm[1]}${suffix}`;
  }
  const gemini = lower.match(/gemini-(\d+(?:\.\d+)?)-(carbon|argon|neon|hydrogen|pro|flash-lite|flash)/);
  if (gemini) {
    const tier = gemini[2]
      .split("-")
      .map((s) => s[0].toUpperCase() + s.slice(1))
      .join(" ");
    return `Gemini ${gemini[1]} ${tier}`;
  }
  const fam = lower.includes("fable")
    ? "Fable"
    : lower.includes("opus")
      ? "Opus"
      : lower.includes("sonnet")
        ? "Sonnet"
        : lower.includes("haiku")
          ? "Haiku"
          : m;
  // Version sits right after the family: opus-4-8 → 4.8, sonnet-5 → 5 (no minor),
  // haiku-4-5-20251001 → 4.5 (trailing date snapshot ignored). Minor is 1–2 digits
  // with a no-trailing-digit guard so an 8-digit date can't be read as a minor.
  const ver = m.match(/(?:fable|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2})(?!\d))?/);
  if (!ver) return fam;
  return ver[2] ? `${fam} ${ver[1]}.${ver[2]}` : `${fam} ${ver[1]}`;
}

// Each family anchors a hue; individual versions within a family get distinct
// shades around that hue, so "Opus 4.7" and "Opus 4.8" read as different
// colours while still grouping visually by family. [h, s, l] of the base shade.
const FAMILY_HSL: Record<string, [number, number, number]> = {
  Fable: [268, 48, 64], // #9a7fd1 — premium tier above Opus
  Opus: [16, 63, 59], // #d97757
  Sonnet: [113, 50, 58], // #6ccb5f
  Haiku: [209, 58, 59], // #5b9bd5
  Sol: [158, 64, 52], // emerald
  Terra: [213, 94, 68], // blue
  Luna: [187, 85, 48], // cyan
  Codex: [160, 84, 39], // OpenAI green
  GPT: [160, 84, 39],
  Gemini: [168, 66, 46], // Google Gemini teal
  GLM: [238, 68, 64], // Z.ai / Zhipu indigo
};
const FALLBACK_HSL: [number, number, number] = [220, 8, 62];

// Build a stable label→colour map from the models actually present. Versions
// in a family are sorted and spread across a lightness (and slight hue) range
// so every model gets its own colour, not one shared per family.
const modelColorMap = computed<Record<string, string>>(() => {
  const families = new Map<string, string[]>();
  for (const m of data.value?.by_model ?? []) {
    const label = modelLabel(m.model);
    const fam = label.split(" ")[0];
    const list = families.get(fam) ?? [];
    if (!list.includes(label)) list.push(label);
    families.set(fam, list);
  }
  const map: Record<string, string> = {};
  for (const [fam, labels] of families) {
    labels.sort();
    const [h, s, l] = FAMILY_HSL[fam] ?? FALLBACK_HSL;
    const n = labels.length;
    labels.forEach((label, i) => {
      // Symmetric spread around the base: single model keeps the base shade.
      const t = n === 1 ? 0 : i / (n - 1) - 0.5; // -0.5 … +0.5
      const light = Math.round(l + t * 30);
      const hue = Math.round(h + t * 16);
      map[label] = `hsl(${hue} ${s}% ${light}%)`;
    });
  }
  return map;
});
function modelColor(label: string): string {
  return modelColorMap.value[label] ?? `hsl(${FALLBACK_HSL[0]} ${FALLBACK_HSL[1]}% ${FALLBACK_HSL[2]}%)`;
}

// Token components. cache_read is muted — it's the cheap per-turn re-read of
// the cached context and typically dwarfs everything else.
type TokenKey = "input" | "output" | "cache_create" | "cache_read";
const TOKEN_TYPES: { key: TokenKey; color: string }[] = [
  { key: "input", color: "var(--hemp)" },
  { key: "output", color: "var(--ok)" },
  { key: "cache_create", color: "var(--next)" },
  { key: "cache_read", color: "var(--paper-4)" },
];
const TOKEN_LABEL: Record<TokenKey, string> = {
  input: "tokInput",
  output: "tokOutput",
  cache_create: "tokCacheCreate",
  cache_read: "tokCacheRead",
};

const tokenBreakdown = computed(() => {
  const tot = data.value?.totals;
  if (!tot) return [];
  return TOKEN_TYPES.map((tt) => ({ key: tt.key, color: tt.color, value: tot[tt.key] }));
});

// Token types the user has hidden from the daily chart (e.g. mute cache_read
// to see the rest at a usable scale).
const hiddenTokens = ref<Set<TokenKey>>(new Set());
function toggleToken(k: TokenKey) {
  if (effectiveChartMode.value !== "tokens") return;
  const next = new Set(hiddenTokens.value);
  if (next.has(k)) next.delete(k);
  else next.add(k);
  hiddenTokens.value = next;
  if (props.active) renderCharts();
}

// Time chart granularity: per-day or aggregated into weeks (Monday-anchored).
type Gran = "day" | "week";
const granularity = ref<Gran>("day");

// Chart display mode: grouped bars by provider, stacked bars by provider, or stacked by token type.
type ChartMode = "grouped" | "stacked" | "tokens";
const chartMode = ref<ChartMode>("grouped");
const effectiveChartMode = computed<ChartMode>(() =>
  metric.value === "cost" && chartMode.value === "tokens" ? "grouped" : chartMode.value,
);

interface ChartPoint {
  label: string;
  values: Record<ChartProviderId, { tokens: number; cost: number }>;
}

interface TokenChartPoint {
  label: string;
  input: number;
  output: number;
  cache_create: number;
  cache_read: number;
}

function emptyProviderValues(): ChartPoint["values"] {
  return Object.fromEntries(
    CHART_PROVIDERS.map((provider) => [provider.id, { tokens: 0, cost: 0 }]),
  ) as ChartPoint["values"];
}

function chartProvider(provider: string): ChartProviderId {
  return PROVIDERS.some((item) => item.id === provider) ? provider as ProviderId : "other";
}

function mondayOf(dateStr: string): string {
  const dt = new Date(dateStr + "T00:00:00");
  const offset = (dt.getDay() + 6) % 7; // 0 = Monday
  dt.setDate(dt.getDate() - offset);
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const d = String(dt.getDate()).padStart(2, "0");
  return `${dt.getFullYear()}-${m}-${d}`;
}

// Daily points, optionally rolled up into weekly buckets for the chart.
const chartPoints = computed<ChartPoint[]>(() => {
  const daily = data.value?.daily_by_provider ?? [];
  const buckets = new Map<string, ChartPoint>();
  const bucketKey = (date: string) => granularity.value === "day" ? date : mondayOf(date);
  for (const p of daily) {
    const key = bucketKey(p.date);
    let a = buckets.get(key);
    if (!a) {
      a = { label: fmtDay(key, locale.value), values: emptyProviderValues() };
      buckets.set(key, a);
    }
    const value = a.values[chartProvider(p.provider)];
    value.tokens += p.total_tokens;
    value.cost += p.cost;
  }
  return [...buckets.entries()].sort((x, y) => x[0].localeCompare(y[0])).map(([, value]) => value);
});

const tokenChartPoints = computed<TokenChartPoint[]>(() => {
  const daily = data.value?.daily ?? [];
  const buckets = new Map<string, TokenChartPoint>();
  const bucketKey = (date: string) => granularity.value === "day" ? date : mondayOf(date);
  for (const p of daily) {
    const key = bucketKey(p.date);
    let a = buckets.get(key);
    if (!a) {
      a = { label: fmtDay(key, locale.value), input: 0, output: 0, cache_create: 0, cache_read: 0 };
      buckets.set(key, a);
    }
    a.input += p.input;
    a.output += p.output;
    a.cache_create += p.cache_create;
    a.cache_read += p.cache_read;
  }
  return [...buckets.entries()].sort((x, y) => x[0].localeCompare(y[0])).map(([, value]) => value);
});

// --- weekday/heatmap helpers ---
// strftime %w: 0=Sun..6=Sat. Display Monday-first.
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0];
const dayLabels = computed(() =>
  WEEKDAY_ORDER.map((w) => t(`day${w}`)),
);

// 7×24 matrix indexed [displayRow][hour] = metric value.
const heatMatrix = computed<number[][]>(() => {
  const grid: number[][] = WEEKDAY_ORDER.map(() => new Array(24).fill(0));
  if (!data.value) return grid;
  for (const c of data.value.heatmap) {
    const row = WEEKDAY_ORDER.indexOf(c.weekday);
    if (row >= 0 && c.hour >= 0 && c.hour < 24) {
      grid[row][c.hour] = metricVal(c.total_tokens, c.cost);
    }
  }
  return grid;
});
const heatMax = computed(() => {
  let max = 0;
  for (const row of heatMatrix.value) for (const v of row) if (v > max) max = v;
  return max;
});
function heatStyle(v: number): Record<string, string> {
  const alpha = heatMax.value > 0 ? Math.min(1, 0.12 + (v / heatMax.value) * 0.88) : 0;
  return { background: v > 0 ? `color-mix(in srgb, var(--hemp) ${Math.round(alpha * 100)}%, transparent)` : "color-mix(in srgb, var(--paper) 4%, transparent)" };
}

const compareDelta = computed(() => {
  if (!compare.value) return null;
  const cur = metricVal(compare.value.current.total_tokens, compare.value.current.cost);
  const prev = metricVal(compare.value.previous.total_tokens, compare.value.previous.cost);
  const pct = prev > 0 ? ((cur - prev) / prev) * 100 : cur > 0 ? 100 : 0;
  return { cur, prev, pct };
});

const avgPerSession = computed(() => {
  const tot = data.value?.totals;
  if (!tot || tot.sessions === 0) return null;
  return {
    tokens: tot.total_tokens / tot.sessions,
    cost: tot.cost / tot.sessions,
  };
});

// --- per-project & anomalies ---
// Merge-link badges (issue #13): aliases each canonical absorbed.
const { aliasesOf } = useProjectLinks();

// Largest project value (in the current metric) — scales the proportional bars.
const projectMax = computed(() => {
  let max = 0;
  for (const p of data.value?.by_project ?? []) {
    const v = metricVal(p.total_tokens, p.cost);
    if (v > max) max = v;
  }
  return max;
});

// Anomalies are detected server-side by tokens, so the "× average" multiple is
// always token-based regardless of the metric toggle.
const avgSessionTokens = computed(() => {
  const tot = data.value?.totals;
  return tot && tot.sessions > 0 ? tot.total_tokens / tot.sessions : 0;
});
function anomalyRatio(s: SessionUsage): number {
  return avgSessionTokens.value > 0 ? s.total_tokens / avgSessionTokens.value : 0;
}

// Session timestamp → numeric date+time for the active locale
// (ru "31.12.2026, 13:57" / en "12/31/2026, 01:57 PM").
function fmtWhen(iso: string): string {
  return fmtDateTime(iso, locale.value);
}

// --- data loading ---
function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86400000).toISOString();
}

async function openDetails() {
  try {
    await invoke("open_analytics_window");
  } catch (e) {
    console.error("open_analytics_window failed", e);
  }
}

let loadSequence = 0;

async function queryAnalytics(showLoading: boolean) {
  const sequence = ++loadSequence;
  if (showLoading) loading.value = true;
  error.value = "";
  const days = rangeDays.value;
  const providers = providerArgs();
  const from = isoDaysAgo(days);
  const to = new Date().toISOString();
  try {
    const [nextData, nextCompare] = await Promise.all([
      invoke<Analytics>("get_analytics", { from, to, providers }),
      invoke<PeriodCompare>("get_analytics_compare", {
        curFrom: from,
        curTo: to,
        prevFrom: isoDaysAgo(days * 2),
        prevTo: from,
        providers,
      }),
    ]);
    if (sequence !== loadSequence) return;
    data.value = nextData;
    compare.value = nextCompare;
    await nextTick();
    if (sequence === loadSequence) renderCharts();
  } catch (e) {
    if (sequence === loadSequence && showLoading) error.value = String(e);
  } finally {
    if (sequence === loadSequence) loading.value = false;
  }
}

async function load() {
  invoke("ingest_cc_usage")
    .then((n) => {
      if (typeof n === "number" && n > 0) void reload();
    })
    .catch(() => {});
  await queryAnalytics(true);
}

async function reload() {
  await queryAnalytics(false);
}

function renderCharts() {
  const d = data.value;
  if (!d) return;
  const gridColor = themeColor("var(--line)");
  const tickColor = themeColor("var(--paper-3)");

  if (dailyCanvas.value) {
    dailyChart?.destroy();
    const isCost = metric.value === "cost";
    const mode = effectiveChartMode.value;
    const isTokenMode = mode === "tokens" && !isCost;
    const isStacked = mode === "stacked" || isTokenMode;

    let labels: string[];
    let datasets: {
      label: string;
      data: number[];
      backgroundColor: string;
      stack?: string;
      maxBarThickness: number;
      borderRadius?: number;
    }[];

    if (isTokenMode) {
      const pts = tokenChartPoints.value;
      labels = pts.map((p) => p.label);
      datasets = TOKEN_TYPES.filter((tt) => !hiddenTokens.value.has(tt.key)).map((tt) => ({
        label: t(TOKEN_LABEL[tt.key]),
        data: pts.map((p) => p[tt.key]),
        backgroundColor: themeColor(tt.color),
        stack: "tokens",
        maxBarThickness: 26,
      }));
    } else {
      const pts = chartPoints.value;
      labels = pts.map((p) => p.label);
      datasets = CHART_PROVIDERS.filter((provider) =>
        d.daily_by_provider.some((point) => chartProvider(point.provider) === provider.id),
      ).map((provider) => ({
        label: t(provider.label),
        data: pts.map((p) => isCost ? p.values[provider.id].cost : p.values[provider.id].tokens),
        backgroundColor: provider.color,
        ...(isStacked ? { stack: "provider" } : { borderRadius: 3 }),
        maxBarThickness: isStacked ? 26 : 18,
      }));
    }

    dailyChart = new Chart(dailyCanvas.value, {
      type: "bar",
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: { ...chartTooltip(),
            filter: (ctx) => (ctx.parsed.y ?? 0) !== 0,
            callbacks: {
              label: (ctx) => `${ctx.dataset.label}: ${isCost ? fmtCost(ctx.parsed.y ?? 0) : fmtTokens(ctx.parsed.y ?? 0) + " tok"}`,
              footer: (items) => {
                const total = items.reduce((sum, item) => sum + (item.parsed.y ?? 0), 0);
                return `${t("analyticsTotal")}: ${isCost ? fmtCost(total) : fmtTokens(total) + " tok"}`;
              },
            },
          },
        },
        scales: {
          x: {
            stacked: isStacked,
            grid: { display: false },
            ticks: { color: tickColor, font: { size: 11, family: "IBM Plex Mono", weight: 600 } },
          },
          y: {
            stacked: isStacked,
            grid: { color: gridColor },
            ticks: {
              color: tickColor,
              font: { size: 11, family: "IBM Plex Mono", weight: 600 },
              callback: (v) => (isCost ? "$" + v : fmtTokens(Number(v))),
            },
          },
        },
      },
    });
  }

  // Model breakdown doughnut
  if (modelCanvas.value) {
    modelChart?.destroy();
    const labels = d.by_model.map((m) => modelLabel(m.model));
    modelChart = new Chart(modelCanvas.value, {
      type: "doughnut",
      data: {
        labels,
        datasets: [
          {
            data: d.by_model.map((m) => metricVal(m.total_tokens, m.cost)),
            backgroundColor: labels.map(modelColor),
            borderWidth: 0,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: "62%",
        plugins: {
          legend: { display: false },
          tooltip: { ...chartTooltip(),
            callbacks: {
              label: (ctx) =>
                `${ctx.label}: ` +
                (metric.value === "cost"
                  ? fmtCost(ctx.parsed)
                  : fmtTokens(ctx.parsed) + " tok"),
            },
          },
        },
      },
    });
  }
}

watch([metric, rangeDays, selectedProviders], () => {
  if (props.active) load();
});
watch(
  () => props.active,
  (a) => {
    if (a) load();
  },
);
watch([granularity, chartMode], () => {
  if (props.active) renderCharts();
});
watch(locale, () => {
  if (props.active) renderCharts();
});

// A merge done in the analytics window (a separate WebView) changes how usage
// aggregates here too — re-read when it fires, if we're visible.
let unlistenLinks: UnlistenFn | null = null;
onMounted(async () => {
  if (props.active) load();
  unlistenLinks = await listen("project-links-changed", () => {
    if (props.active) void reload();
  });
});
const stopThemeWatch = onThemeChange(() => {
  if (props.active) renderCharts();
});
onUnmounted(() => {
  stopThemeWatch();
  dailyChart?.destroy();
  modelChart?.destroy();
  unlistenLinks?.();
});
</script>

<template>
  <div class="analytics">
    <!-- Controls -->
    <div class="controls">
      <div class="seg">
        <button :class="{ on: rangeDays === 7 }" @click="rangeDays = 7">{{ t('range7d') }}</button>
        <button :class="{ on: rangeDays === 30 }" @click="rangeDays = 30">{{ t('range30d') }}</button>
      </div>
      <div class="seg">
        <button :class="{ on: metric === 'cost' }" @click="metric = 'cost'">{{ t('metricCost') }}</button>
        <button :class="{ on: metric === 'tokens' }" @click="metric = 'tokens'">{{ t('metricTokens') }}</button>
      </div>
      <button class="more-btn" @click="openDetails" :title="t('analyticsOpenDetails')">
        {{ t('analyticsMore') }}
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M7 17 17 7" />
          <path d="M7 7h10v10" />
        </svg>
      </button>
    </div>

    <div class="provider-filters" :aria-label="t('analyticsProviderFilter')">
      <button
        type="button"
        class="provider-chip"
        :class="{ on: selectedProviders.size === 0 }"
        :aria-pressed="selectedProviders.size === 0"
        @click="selectAllProviders"
      >
        {{ t('analyticsProviderAll') }}
      </button>
      <button
        v-for="provider in PROVIDERS"
        :key="provider.id"
        type="button"
        class="provider-chip"
        :class="{ on: selectedProviders.has(provider.id) }"
        :aria-pressed="selectedProviders.has(provider.id)"
        @click="toggleProvider(provider.id)"
      >
        <span class="provider-dot" :style="{ background: provider.color }"></span>
        {{ t(provider.label) }}
      </button>
    </div>

    <div v-if="error" class="empty">{{ error }}</div>
    <div v-else-if="loading && !data" class="empty">
      <div class="spinner"></div>
    </div>
    <div v-else-if="data && data.totals.messages === 0" class="empty">
      {{ t('analyticsEmpty') }}
    </div>

    <template v-else-if="data">
      <!-- Summary -->
      <div class="summary">
        <div class="stat">
          <div class="stat-val">{{ fmtMetric(data.totals.total_tokens, data.totals.cost) }}</div>
          <div class="stat-lbl">{{ t('analyticsTotal') }}</div>
        </div>
        <div class="stat" v-if="compareDelta">
          <div class="stat-val" :class="compareDelta.pct >= 0 ? 'up' : 'down'">
            {{ compareDelta.pct >= 0 ? '+' : '' }}{{ compareDelta.pct.toFixed(0) }}%
          </div>
          <div class="stat-lbl">{{ t('analyticsVsPrev') }}</div>
        </div>
        <div class="stat" v-if="avgPerSession">
          <div class="stat-val">{{ fmtMetric(avgPerSession.tokens, avgPerSession.cost) }}</div>
          <div class="stat-lbl">{{ t('analyticsPerSession') }}</div>
        </div>
      </div>

      <!-- Anomalous spend warning -->
      <div class="alert-card" v-if="data.anomalies.length">
        <div class="alert-head">
          <span class="alert-ic">!</span>
          <span>{{ t('anomalyBanner', { count: data.anomalies.length }) }}</span>
        </div>
        <div class="anomaly-list">
          <div v-for="s in data.anomalies" :key="s.session_id" class="anomaly-row">
            <span class="anomaly-when">{{ fmtWhen(s.start) }}</span>
            <span class="anomaly-proj">
              <ProjectLabel :name="s.project" :aliases="aliasesOf(s.project)" />
            </span>
            <span class="anomaly-mult">×{{ anomalyRatio(s).toFixed(1) }}</span>
            <span class="anomaly-val">{{ fmtMetric(s.total_tokens, s.cost) }}</span>
          </div>
        </div>
      </div>

      <!-- Usage over time (day / week) -->
      <div class="block">
        <div class="block-head">
          <div class="block-title">{{ t('analyticsUsage') }}</div>
          <div class="block-head-actions">
            <div class="seg seg-sm">
              <button :class="{ on: effectiveChartMode === 'grouped' }" @click="chartMode = 'grouped'">{{ t('chartGrouped') }}</button>
              <button :class="{ on: effectiveChartMode === 'stacked' }" @click="chartMode = 'stacked'">{{ t('chartStacked') }}</button>
              <button v-if="metric === 'tokens'" :class="{ on: effectiveChartMode === 'tokens' }" @click="chartMode = 'tokens'">{{ t('chartModeTokens') }}</button>
            </div>
            <div class="seg seg-sm">
              <button :class="{ on: granularity === 'day' }" @click="granularity = 'day'">{{ t('granDay') }}</button>
              <button :class="{ on: granularity === 'week' }" @click="granularity = 'week'">{{ t('granWeek') }}</button>
            </div>
          </div>
        </div>
        <div class="chart-wrap"><canvas ref="dailyCanvas"></canvas></div>
      </div>

      <div class="block" v-if="metric === 'tokens'">
        <div class="block-head">
          <div class="block-title">{{ t('tokBreakdown') }}</div>
        </div>
        <div class="tok-filters">
          <button
            v-for="b in tokenBreakdown"
            :key="b.key"
            type="button"
            class="tok-chip"
            :class="{
              clickable: effectiveChartMode === 'tokens',
              off: effectiveChartMode === 'tokens' && hiddenTokens.has(b.key),
            }"
            @click="toggleToken(b.key)"
          >
            <span
              class="tok-check"
              :style="{
                background: effectiveChartMode === 'tokens' && hiddenTokens.has(b.key) ? 'transparent' : b.color,
                borderColor: b.color,
              }"
            ></span>
            <span class="tok-name">{{ t(TOKEN_LABEL[b.key]) }}</span>
            <span class="tok-val">{{ fmtTokens(b.value) }}</span>
          </button>
        </div>
        <div class="tok-note">{{ t('tokCacheNote') }}</div>
      </div>

      <!-- Model breakdown -->
      <div class="block" v-if="data.by_model.length">
        <div class="block-title">{{ t('analyticsByModel') }}</div>
        <div class="model-row">
          <div class="donut-wrap"><canvas ref="modelCanvas"></canvas></div>
          <div class="legend">
            <div v-for="m in data.by_model" :key="m.model" class="legend-item">
              <span class="dot" :style="{ background: modelColor(modelLabel(m.model)) }"></span>
              <span class="legend-name">{{ modelLabel(m.model) }}</span>
              <span class="legend-val">{{ fmtMetric(m.total_tokens, m.cost) }}</span>
            </div>
          </div>
        </div>
      </div>

      <!-- By project -->
      <div class="block" v-if="data.by_project.length">
        <div class="block-title">{{ t('analyticsByProject') }}</div>
        <div class="pbars">
          <div v-for="p in data.by_project" :key="p.project ?? '∅'" class="pbar-row">
            <div class="pbar-head">
              <span class="pbar-name">
                <ProjectLabel :name="p.project" :aliases="aliasesOf(p.project)" />
              </span>
              <span class="pbar-val">{{ fmtMetric(p.total_tokens, p.cost) }}</span>
            </div>
            <div class="pbar-track">
              <div
                class="pbar-fill"
                :style="{ width: projectMax ? (metricVal(p.total_tokens, p.cost) / projectMax) * 100 + '%' : '0%' }"
              ></div>
            </div>
          </div>
        </div>
      </div>

      <!-- Heatmap -->
      <div class="block">
        <div class="block-title">{{ t('analyticsHeatmap') }}</div>
        <div class="heatmap">
          <div v-for="(row, ri) in heatMatrix" :key="ri" class="heat-row">
            <span class="heat-day">{{ dayLabels[ri] }}</span>
            <div class="heat-cells">
              <i
                v-for="(v, hi) in row"
                :key="hi"
                class="heat-cell"
                :style="heatStyle(v)"
                :title="`${dayLabels[ri]} ${hi}:00 — ${fmtMetric(v, v)}`"
              ></i>
            </div>
          </div>
          <div class="heat-axis">
            <span>0</span><span>6</span><span>12</span><span>18</span><span>23</span>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.analytics {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.controls {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.provider-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.provider-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 9px;
  border: 1px solid var(--stroke-strong);
  border-radius: 999px;
  background: transparent;
  color: var(--text-3);
  font-family: var(--segoe);
  font-size: var(--fs-12);
  cursor: pointer;
}
.provider-chip.on {
  background: color-mix(in srgb, var(--accent) 16%, transparent);
  border-color: var(--accent);
  color: var(--text);
}
.provider-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
}
.more-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 10px;
  border: 1px solid var(--stroke-strong);
  border-radius: 6px;
  background: transparent;
  color: var(--text-3);
  font-size: var(--fs-13);
  font-family: var(--segoe);
  cursor: pointer;
  transition: background 120ms, color 120ms, border-color 120ms;
}
.more-btn:hover {
  background: color-mix(in srgb, var(--paper) 4%, transparent);
  color: var(--text);
  border-color: var(--accent);
}

.seg {
  display: flex;
  border: 1px solid var(--stroke-strong);
  border-radius: 6px;
  overflow: hidden;
}
.seg button {
  padding: 7px 15px;
  border: none;
  background: transparent;
  color: var(--text-3);
  font-size: var(--fs-13);
  font-family: var(--segoe);
  cursor: pointer;
  transition: background 120ms, color 120ms;
}
.seg button + button {
  border-left: 1px solid var(--stroke-strong);
}
.seg button.on {
  background: var(--accent);
  color: var(--on-accent);
}

.summary {
  display: flex;
  gap: 8px;
}
.stat {
  flex: 1;
  background: var(--card-bg, color-mix(in srgb, var(--paper) 3%, transparent));
  border: 1px solid var(--stroke-strong);
  border-radius: 8px;
  padding: 10px 10px;
  text-align: center;
}
.stat-val {
  font-family: var(--mono);
  font-size: var(--fs-22);
  font-weight: 600;
  line-height: var(--lh-22);
  color: var(--text);
  font-variant-numeric: tabular-nums;
}
.stat-val.up { color: var(--crit); }
.stat-val.down { color: var(--ok); }
.stat-lbl {
  font-family: var(--mono);
  font-size: var(--fs-11);
  font-weight: 600;
  line-height: var(--lh-11);
  color: var(--text-3);
  margin-top: 3px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
}

.block {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.block-title {
  font-family: var(--mono);
  font-size: var(--fs-11);
  font-weight: 600;
  line-height: var(--lh-11);
  color: var(--text-3);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}
.block-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.block-head-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.tok-chip.clickable {
  cursor: pointer;
}
.tok-chip.clickable:hover {
  border-color: var(--accent);
}
.tok-chip.off {
  opacity: 0.45;
}
.seg-sm button {
  padding: 4px 10px;
  font-size: var(--fs-13);
}
.chart-wrap {
  height: 160px;
  position: relative;
}

.model-row {
  display: flex;
  align-items: center;
  gap: 14px;
}
.donut-wrap {
  width: 124px;
  height: 124px;
  flex-shrink: 0;
}
.legend {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.legend-item {
  display: flex;
  align-items: center;
  gap: 9px;
  font-size: var(--fs-13);
}
.legend-item .dot {
  width: 11px;
  height: 11px;
  border-radius: 2px;
  flex-shrink: 0;
}
.legend-name {
  color: var(--text-2);
  flex: 1;
}
.legend-val {
  color: var(--text-3);
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
}

.tok-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.tok-chip {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px 6px 8px;
  border: 1px solid var(--stroke-strong);
  border-radius: 8px;
  background: var(--card-bg, color-mix(in srgb, var(--paper) 3%, transparent));
  font-family: var(--segoe);
  font-size: var(--fs-13);
}
.tok-check {
  width: 16px;
  height: 16px;
  border-radius: 4px;
  border: 1.5px solid;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: background 120ms;
}
.tok-name {
  color: var(--text-2);
}
.tok-val {
  color: var(--text-3);
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
}

.tok-note {
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-3);
  margin-top: 2px;
}

.heatmap {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.heat-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.heat-day {
  width: 30px;
  font-family: var(--mono);
  font-size: var(--fs-11);
  font-weight: 600;
  letter-spacing: 0.06em;
  line-height: var(--lh-11);
  color: var(--text-3);
  flex-shrink: 0;
  text-transform: uppercase;
}
.heat-cells {
  display: grid;
  grid-template-columns: repeat(24, 1fr);
  gap: 2px;
  flex: 1;
}
.heat-cell {
  aspect-ratio: 1;
  border-radius: 2px;
}
.heat-axis {
  display: flex;
  justify-content: space-between;
  margin-left: 36px;
  font-family: var(--mono);
  font-size: var(--fs-11);
  font-weight: 600;
  letter-spacing: 0.06em;
  line-height: var(--lh-11);
  color: var(--text-3);
  text-transform: uppercase;
}

/* Anomalous-spend warning card */
.alert-card {
  border: 1px solid color-mix(in srgb, var(--crit) 40%, transparent);
  background: color-mix(in srgb, var(--crit) 8%, transparent);
  border-radius: 8px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.alert-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-13);
  font-weight: 600;
  color: var(--crit);
}
.alert-ic {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--crit);
  color: var(--ink-0);
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  font-size: var(--fs-13);
}
.anomaly-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.anomaly-row {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: var(--fs-13);
}
.anomaly-when {
  color: var(--text-3);
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}
.anomaly-proj {
  color: var(--text-2);
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.anomaly-mult {
  color: var(--crit);
  font-family: var(--mono);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}
.anomaly-val {
  color: var(--text-3);
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

/* Per-project proportional bars */
.pbars {
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.pbar-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  font-size: var(--fs-13);
  margin-bottom: 3px;
}
.pbar-name {
  flex: 1;
  min-width: 0;
  color: var(--text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pbar-val {
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}
.pbar-track {
  height: 7px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--paper) 6%, transparent);
  overflow: hidden;
}
.pbar-fill {
  height: 100%;
  border-radius: 4px;
  background: var(--accent);
  transition: width 200ms;
}

.empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-3);
  font-size: var(--fs-13);
  padding: 40px 0;
}
</style>
