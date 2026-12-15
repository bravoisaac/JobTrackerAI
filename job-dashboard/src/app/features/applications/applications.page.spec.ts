import { TestBed } from '@angular/core/testing';
import { MatSnackBar } from '@angular/material/snack-bar';
import { of } from 'rxjs';
import { vi } from 'vitest';
import { JobService } from '../jobs/job.service';
import { JobsStore } from '../jobs/jobs.store';
import { Job } from '../jobs/types';
import { ApplicationsPageComponent } from './applications.page';

describe('Seguimiento de postulaciones', () => {
  it('filtra pendientes y enviadas sin alterar los contadores generales', () => {
    const jobs: Job[] = [
      {
        id: 1,
        titulo: 'Desarrollo',
        empresa: 'Árbol',
        ubicacion: 'Concepción',
        aplicado: false,
        application_status: 'ready_for_review',
        match_score: 90,
        link: '',
        descripcion: '',
      },
      {
        id: 2,
        titulo: 'Datos',
        empresa: 'Beta',
        ubicacion: 'Remoto',
        aplicado: true,
        match_score: 80,
        link: '',
        descripcion: '',
        aplicado_at: '2026-12-14T12:00:00Z',
      },
    ];
    localStorage.clear();
    const applyToJob = vi.fn(() => of({ ...jobs[0], aplicado: true }));
    TestBed.configureTestingModule({
      providers: [
        {
          provide: JobsStore,
          useValue: {
            collection$: of({ jobs, loading: false }),
            ensureLoaded: vi.fn(),
            applyToJob,
          },
        },
        { provide: JobService, useValue: {} },
        { provide: MatSnackBar, useValue: { open: vi.fn() } },
      ],
    });
    const page = TestBed.runInInjectionContext(() => new ApplicationsPageComponent());
    let vm: any;
    page.vm$.subscribe((value) => (vm = value));
    page.statusControl.setValue('ready');
    page.searchControl.setValue('arbol concepcion');
    expect(vm.trackedJobs.map((job: Job) => job.id)).toEqual([1]);
    expect(vm.submittedCount).toBe(1);
    expect(vm.readyCount).toBe(1);
    page.statusControl.setValue('submitted');
    expect(vm.trackedJobs).toHaveLength(0);
    page.clearFilters();
    expect(vm.trackedJobs).toHaveLength(2);
    page.markSubmitted(jobs[0]);
    page.markSubmitted(jobs[1]);
    expect(applyToJob).toHaveBeenCalledExactlyOnceWith(1);
    TestBed.resetTestingModule();
  });
});
