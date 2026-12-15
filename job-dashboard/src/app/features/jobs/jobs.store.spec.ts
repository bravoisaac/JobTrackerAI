import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { vi } from 'vitest';
import { JobService } from './job.service';
import { JobsStore, JobsVm } from './jobs.store';
import { Job } from './types';

const jobs: Job[] = [
  {
    id: 1,
    titulo: 'Analista de datos',
    empresa: 'Árbol',
    ubicacion: 'Concepción',
    descripcion: 'SQL y reportes',
    tecnologias: ['SQL'],
    match_score: 80,
    aplicado: false,
    link: 'https://example.com/1',
  },
  {
    id: 2,
    titulo: 'Desarrollo Python',
    empresa: 'Beta',
    ubicacion: 'Remoto',
    descripcion: 'APIs',
    tecnologias: ['Python'],
    match_score: 95,
    aplicado: false,
    link: 'https://example.com/2',
  },
];

describe('JobsStore', () => {
  let store: JobsStore;
  let vm: JobsVm;
  const applied = {
    ...jobs[0],
    aplicado: true,
    aplicado_at: '2026-12-14T12:00:00Z',
    application_status: 'submitted' as const,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    TestBed.configureTestingModule({
      providers: [
        { provide: JobService, useValue: { getJobs: () => of(jobs), apply: () => of(applied) } },
      ],
    });
    store = TestBed.inject(JobsStore);
    store.vm$.subscribe((value) => (vm = value));
    vi.advanceTimersByTime(300);
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
  });

  it('busca con varias palabras y sin exigir tildes', () => {
    store.searchControl.setValue('arbol reportes');
    store.locationControl.setValue('concepcion');
    vi.advanceTimersByTime(300);
    expect(vm.filteredJobs.map((job) => job.id)).toEqual([1]);
    expect(vm.technologies).toEqual(['Python', 'SQL']);
  });

  it('limpia también los filtros que ocultan resultados', () => {
    store.techControl.setValue('Java');
    expect(vm.filteredJobs).toHaveLength(0);
    store.clearFilters();
    vi.advanceTimersByTime(300);
    expect(vm.filteredJobs).toHaveLength(2);
    expect(store.hideAppliedControl.value).toBe(false);
  });

  it('conserva los filtros al volver a la lista', () => {
    store.searchControl.setValue('Python');
    vi.advanceTimersByTime(300);
    let returned: JobsVm | undefined;
    const subscription = store.vm$.subscribe((value) => (returned = value));
    vi.advanceTimersByTime(300);
    expect(returned?.filteredJobs.map((job) => job.id)).toEqual([2]);
    subscription.unsubscribe();
  });

  it('actualiza la fecha, el estado y el gráfico usando la respuesta del servidor', () => {
    store.applyToJob(1).subscribe();
    expect(store.snapshot().jobs[0]).toEqual(applied);
    expect(vm.applicationsChart.data.labels).toEqual(['2026-12-14']);
    expect(vm.appliedCount).toBe(1);
  });
});
