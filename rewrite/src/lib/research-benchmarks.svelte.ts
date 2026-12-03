import { call, native } from "./api";
import { BUNDLED_RESEARCH, type ResearchDataset } from "./research-benchmarks";

class ResearchBenchmarksStore {
  data = $state<ResearchDataset>(BUNDLED_RESEARCH);
  source = $state<"live" | "cache" | "bundled">("bundled");
  fetchedAt = $state<number | null>(null);
  loading = $state(false);
  private loaded = false;
  private inflight: Promise<void> | null = null;

  async ensure(): Promise<void> {
    if (!native || this.loaded) return;
    if (this.inflight) return this.inflight;
    this.inflight = this.fetch(false);
    try {
      await this.inflight;
    } finally {
      this.inflight = null;
    }
  }

  async refresh(): Promise<void> {
    if (!native) return;
    if (this.inflight) return this.inflight;
    this.inflight = this.fetch(true);
    try {
      await this.inflight;
    } finally {
      this.inflight = null;
    }
  }

  private async fetch(force: boolean): Promise<void> {
    this.loading = true;
    try {
      const reply = await call("get_research_benchmarks", { refresh: force });
      this.data = reply.data;
      this.source = reply.source;
      this.fetchedAt = reply.fetchedAt ?? null;
      this.loaded = true;
    } catch {
      // Keep the bundled or previously cached dataset; never block the chart.
    } finally {
      this.loading = false;
    }
  }
}

export const researchBenchmarks = new ResearchBenchmarksStore();
