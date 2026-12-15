import { inject, Injectable } from '@angular/core';
import { FormControl } from '@angular/forms';
import { ChartConfiguration } from 'chart.js';
import {
  BehaviorSubject,
  combineLatest,
  debounceTime,
  defer,
  distinctUntilChanged,
  map,
  of,
  startWith,
  switchMap,
  tap,
} from 'rxjs';

import { JobService } from './job.service';
import { Job } from './types';
import { PrepareApplicationsRequest } from './types';
import { SettingsStore } from '../settings/settings.store';

type JobsState = {
  loading: boolean;
  jobs: Job[];
  error?: string;
};

export type JobsVm = {
  loading: boolean;
  error?: string;
  jobsCount: number;
  appliedCount: number;
  successRate: number;
  filteredJobs: Job[];
  technologies: string[];
  readyCount: number;
  applicationsChart: { data: any; options: ChartConfiguration['options'] };
};

@Injectable({ providedIn: 'root' })
export class JobsStore {
  private readonly jobService = inject(JobService);
  private readonly settingsStore = inject(SettingsStore);
  private readonly initialSettings = this.settingsStore.snapshot();

  private readonly state$ = new BehaviorSubject<JobsState>({ loading: false, jobs: [] });
  private loadRequestId = 0;

  readonly jobs$ = this.state$.pipe(map((s) => s.jobs));
  readonly collection$ = this.state$.asObservable();

  readonly searchControl = new FormControl('', { nonNullable: true });
  readonly techControl = new FormControl(this.initialSettings.preferredTechnology, {
    nonNullable: true,
  });
  readonly locationControl = new FormControl(this.initialSettings.preferredLocation, {
    nonNullable: true,
  });
  readonly minScoreControl = new FormControl<number | null>(this.initialSettings.minScoreDefault);
  readonly hideAppliedControl = new FormControl(this.initialSettings.hideAppliedByDefault, {
    nonNullable: true,
  });
  readonly sortControl = new FormControl<'score' | 'company' | 'title'>('score', {
    nonNullable: true,
  });

  private readonly search$ = controlValues(this.searchControl).pipe(
    debounceTime(250),
    distinctUntilChanged(),
  );
  private readonly tech$ = controlValues(this.techControl).pipe(distinctUntilChanged());
  private readonly location$ = controlValues(this.locationControl).pipe(
    debounceTime(150),
    distinctUntilChanged(),
  );
  private readonly minScore$ = controlValues(this.minScoreControl).pipe(distinctUntilChanged());
  private readonly hideApplied$ = controlValues(this.hideAppliedControl).pipe(
    distinctUntilChanged(),
  );

  readonly vm$ = combineLatest([
    this.state$,
    this.search$,
    this.tech$,
    this.location$,
    this.minScore$,
    this.hideApplied$,
    controlValues(this.sortControl),
  ]).pipe(
    map(([state, search, tech, location, minScore, hideApplied, sort]) => {
      const jobsSorted = [...state.jobs].sort((a, b) => {
        if (sort === 'company') return a.empresa.localeCompare(b.empresa, 'es');
        if (sort === 'title') return a.titulo.localeCompare(b.titulo, 'es');
        return (b.match_score ?? 0) - (a.match_score ?? 0);
      });

      const searchTerms = normalizeText(search).split(/\s+/).filter(Boolean);
      const techNorm = normalizeText(tech);
      const locationNorm = normalizeText(location);
      const min = Math.max(0, Math.min(100, Number(minScore) || 0));

      const filteredJobs = jobsSorted.filter((j) => {
        const searchable = normalizeText(
          [j.titulo, j.empresa, j.descripcion, ...(j.tecnologias ?? [])].join(' '),
        );
        const inSearch = searchTerms.every((term) => searchable.includes(term));

        const inTech =
          !techNorm ||
          (j.tecnologias ?? []).some((t) => normalizeText(t).includes(techNorm)) ||
          normalizeText(j.descripcion).includes(techNorm) ||
          normalizeText(j.titulo).includes(techNorm);

        const inLocation = !locationNorm || normalizeText(j.ubicacion).includes(locationNorm);

        const inScore = (j.match_score ?? 0) >= min;

        const inApplied = !hideApplied || !j.aplicado;

        return inSearch && inTech && inLocation && inScore && inApplied;
      });

      const jobsCount = state.jobs.length;
      const appliedCount = state.jobs.filter((j) => j.aplicado).length;

      return {
        loading: state.loading,
        error: state.error,
        jobsCount,
        appliedCount,
        successRate: jobsCount ? appliedCount / jobsCount : 0,
        filteredJobs,
        technologies: [
          ...new Set([
            ...state.jobs.flatMap((job) => job.tecnologias ?? []),
            ...(tech ? [tech] : []),
          ]),
        ].sort((a, b) => a.localeCompare(b, 'es')),
        readyCount: state.jobs.filter(
          (job) => !job.aplicado && job.application_status === 'ready_for_review',
        ).length,
        applicationsChart: buildApplicationsChart(state.jobs),
      } satisfies JobsVm;
    }),
  );

  constructor() {
    this.loadJobs();
  }

  snapshot() {
    return this.state$.value;
  }

  ensureLoaded() {
    if (!this.state$.value.jobs.length && !this.state$.value.loading) this.loadJobs();
  }

  loadJobs() {
    const requestId = ++this.loadRequestId;
    this.state$.next({ ...this.state$.value, loading: true, error: undefined });
    this.jobService.getJobs().subscribe({
      next: (jobs) => {
        if (requestId === this.loadRequestId) this.state$.next({ loading: false, jobs });
      },
      error: (e) => {
        if (requestId !== this.loadRequestId) return;
        this.state$.next({
          loading: false,
          jobs: this.state$.value.jobs,
          error: getErrorMessage(e),
        });
      },
    });
  }

  applyToJob(jobId: number) {
    return of(null).pipe(
      switchMap(() => this.jobService.apply(jobId)),
      tap((job) => this.replaceJob(job)),
    );
  }

  clearFilters() {
    this.searchControl.setValue('');
    this.techControl.setValue('');
    this.locationControl.setValue('');
    this.minScoreControl.setValue(0);
    this.hideAppliedControl.setValue(false);
  }

  replaceJob(updated: Job) {
    const jobs = this.state$.value.jobs.map((job) => (job.id === updated.id ? updated : job));
    this.state$.next({ ...this.state$.value, jobs });
  }

  prepareApplications(payload: PrepareApplicationsRequest) {
    return this.jobService.prepareApplications(payload).pipe(
      tap((response) => {
        if (!response.prepared.length) return;
        const preparedById = new Map(response.prepared.map((job) => [job.id, job]));
        const jobs = this.state$.value.jobs.map((job) => preparedById.get(job.id) ?? job);
        this.state$.next({ ...this.state$.value, jobs });
      }),
    );
  }

  scoreClass(score: number) {
    if (score > 80) return 'score--good';
    if (score >= 50) return 'score--mid';
    return 'score--low';
  }

  scoreColor(score: number): 'primary' | 'accent' | 'warn' {
    if (score > 80) return 'primary';
    if (score >= 50) return 'accent';
    return 'warn';
  }
}

function normalizeText(value?: string) {
  return (value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

function controlValues<T>(control: FormControl<T>) {
  return defer(() => control.valueChanges.pipe(startWith(control.value)));
}

function getErrorMessage(error: unknown) {
  if (typeof error === 'object' && error && 'message' in error) {
    const message = String(error.message).trim();
    if (message) return message;
  }
  return 'No se pudieron cargar los trabajos.';
}

function buildApplicationsChart(jobs: Job[]) {
  const labels: string[] = [];
  const values: number[] = [];

  const applied = jobs.filter((j) => j.aplicado);
  const withDate = applied.filter((j) => Boolean(j.aplicado_at));

  if (withDate.length) {
    const counts = new Map<string, number>();
    for (const job of withDate) {
      const key = String(job.aplicado_at).slice(0, 10);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const sorted = [...counts.entries()].sort(([a], [b]) => a.localeCompare(b));
    for (const [day, count] of sorted) {
      labels.push(day);
      values.push(count);
    }
  } else {
    labels.push('Aplicaciones');
    values.push(applied.length);
  }

  const data = {
    labels,
    datasets: [
      {
        label: 'Postulaciones',
        data: values,
        backgroundColor: 'rgba(33, 150, 243, 0.35)',
        borderColor: 'rgba(33, 150, 243, 0.9)',
        borderWidth: 1,
        borderRadius: 8,
      },
    ],
  };

  const options: ChartConfiguration['options'] = {
    responsive: true,
    plugins: { legend: { display: false } },
    scales: {
      x: { grid: { display: false } },
      y: { beginAtZero: true },
    },
  };

  return { data, options };
}
