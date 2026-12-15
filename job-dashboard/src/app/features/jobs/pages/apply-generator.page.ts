import { AsyncPipe } from '@angular/common';
import { Component, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatSnackBar } from '@angular/material/snack-bar';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { Clipboard, ClipboardModule } from '@angular/cdk/clipboard';
import {
  catchError,
  combineLatest,
  concatMap,
  debounceTime,
  EMPTY,
  filter,
  finalize,
  groupBy,
  map,
  merge,
  mergeMap,
  of,
  startWith,
  Subject,
  switchMap,
  tap,
} from 'rxjs';

import { JobService } from '../job.service';
import { JobsStore } from '../jobs.store';
import { ProfileStore } from '../../profile/profile.store';

type GeneratorViewModel =
  | { status: 'loading' }
  | { status: 'success'; mock: boolean }
  | { status: 'error'; message: string };

@Component({
  selector: 'app-apply-generator-page',
  imports: [
    AsyncPipe,
    RouterLink,
    ReactiveFormsModule,
    ClipboardModule,
    MatCardModule,
    MatButtonModule,
    MatIconModule,
    MatProgressSpinnerModule,
  ],
  templateUrl: './apply-generator.page.html',
  styleUrl: './apply-generator.page.scss',
})
export class ApplyGeneratorPageComponent {
  private readonly route = inject(ActivatedRoute);
  private readonly jobService = inject(JobService);
  private readonly clipboard = inject(Clipboard);
  private readonly snackBar = inject(MatSnackBar);
  private readonly jobsStore = inject(JobsStore);
  private readonly destroyRef = inject(DestroyRef);
  readonly profileStore = inject(ProfileStore);

  readonly correoControl = new FormControl('', { nonNullable: true });
  readonly mensajeControl = new FormControl('', { nonNullable: true });
  readonly cvControl = new FormControl('', { nonNullable: true });
  readonly markingApplied = signal(false);
  readonly saveState = signal<'saved' | 'saving' | 'error'>('saved');
  private readonly retryRequest$ = new Subject<boolean>();
  private readonly saveRequest$ = new Subject<void>();
  private readonly loadedJobId = signal<number | null>(null);
  private mock = false;
  private editRevision = 0;

  readonly job$ = combineLatest([this.route.paramMap, this.jobsStore.jobs$]).pipe(
    map(([params, jobs]) => jobs.find((job) => job.id === Number(params.get('id')))),
  );

  constructor() {
    this.jobsStore.ensureLoaded();
    merge(
      this.correoControl.valueChanges,
      this.mensajeControl.valueChanges,
      this.cvControl.valueChanges,
      this.saveRequest$,
    )
      .pipe(
        filter(() => this.loadedJobId() !== null),
        map(() => ({
          revision: ++this.editRevision,
          jobId: this.loadedJobId()!,
          material: {
            correo: this.correoControl.value,
            mensaje_linkedin: this.mensajeControl.value,
            cv: this.cvControl.value,
            mock: this.mock,
          },
        })),
        tap(() => this.saveState.set('saving')),
        takeUntilDestroyed(this.destroyRef),
        groupBy(({ jobId }) => jobId),
        mergeMap((edits) => edits.pipe(debounceTime(400))),
        concatMap(({ jobId, material, revision }) =>
          this.jobService.saveMaterial(jobId, material).pipe(
            tap(() => {
              if (revision === this.editRevision && jobId === this.loadedJobId())
                this.saveState.set('saved');
            }),
            catchError(() => {
              if (revision === this.editRevision && jobId === this.loadedJobId())
                this.saveState.set('error');
              return EMPTY;
            }),
          ),
        ),
      )
      .subscribe();
  }

  readonly vm$ = this.route.paramMap.pipe(
    map((params) => Number(params.get('id'))),
    tap(() => this.loadedJobId.set(null)),
    switchMap((jobId) =>
      this.retryRequest$.pipe(
        startWith(false),
        switchMap((regenerate) =>
          (regenerate ? of({ material: null }) : this.jobService.getMaterial(jobId)).pipe(
            switchMap(({ material }) =>
              material
                ? of(material)
                : this.jobService
                    .generate({
                      job_id: jobId,
                      profile: this.profileStore.snapshot(),
                    })
                    .pipe(
                      concatMap((generated) =>
                        this.jobService.saveMaterial(jobId, {
                          ...generated,
                          cv: generated.cv ?? '',
                        }),
                      ),
                    ),
            ),
            tap((response) => {
              this.correoControl.setValue(response.correo ?? '', { emitEvent: false });
              this.mensajeControl.setValue(response.mensaje_linkedin ?? '', { emitEvent: false });
              this.cvControl.setValue(response.cv ?? '', { emitEvent: false });
              this.mock = Boolean(response.mock);
              this.loadedJobId.set(jobId);
              this.saveState.set('saved');
                this.jobsStore.loadJobs();
            }),
            map(
              (response) =>
                ({ status: 'success', mock: Boolean(response.mock) }) as GeneratorViewModel,
            ),
            catchError((error) =>
              of({
                status: 'error',
                message: getErrorMessage(error),
              } as GeneratorViewModel),
            ),
            startWith({ status: 'loading' } as GeneratorViewModel),
          ),
        ),
      ),
    ),
  );

  copyCorreo() {
    this.copyText(this.correoControl.value, 'Correo');
  }

  copyMensaje() {
    this.copyText(this.mensajeControl.value, 'Mensaje');
  }

  copyCv() {
    this.copyText(this.cvControl.value, 'CV');
  }

  retry() {
    this.retryRequest$.next(false);
  }

  regenerate() {
    this.loadedJobId.set(null);
    this.retryRequest$.next(true);
  }

  saveNow() {
    this.saveRequest$.next();
  }

  markApplied() {
    if (this.markingApplied()) return;
    const jobId = Number(this.route.snapshot.paramMap.get('id'));
    this.markingApplied.set(true);
    this.jobsStore
      .applyToJob(jobId)
      .pipe(finalize(() => this.markingApplied.set(false)))
      .subscribe({
        next: () =>
          this.snackBar.open('Postulación registrada como enviada', 'Cerrar', { duration: 2500 }),
        error: () => undefined,
      });
  }

  openApplicationPortal() {
    const jobId = Number(this.route.snapshot.paramMap.get('id'));
    const job = this.jobsStore.snapshot().jobs.find((item) => item.id === jobId);
    if (!job?.link) {
      this.snackBar.open('La oferta no tiene un enlace válido.', 'Cerrar', { duration: 3000 });
      return;
    }
    window.open(job.link, '_blank', 'noopener');
  }

  private copyText(text: string, label: string) {
    if (!text.trim()) {
      this.snackBar.open(`No hay ${label.toLowerCase()} para copiar.`, 'Cerrar', {
        duration: 2500,
      });
      return;
    }
    const copied = this.clipboard.copy(text);
    this.snackBar.open(
      copied ? `${label} copiado` : `No se pudo copiar ${label.toLowerCase()}`,
      'Cerrar',
      {
        duration: 2500,
      },
    );
  }
}

function getErrorMessage(error: unknown) {
  if (typeof error === 'object' && error && 'message' in error) {
    const message = String(error.message).trim();
    if (message) return message;
  }
  return 'No se pudo generar la postulación. Revisa la configuración e inténtalo nuevamente.';
}
