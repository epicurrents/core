/**
 * Trend service — manages the dedicated trend worker.
 * @package    epicurrents/core
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import GenericService from '#assets/service/GenericService'
import InlineTrendWorker from '../../../workers/trend.worker.entry.ts?worker&inline'
import type {
    BiosignalTrendEpoch,
    BiosignalDownsamplingMethod,
    BiosignalTrendDerivation,
    BiosignalTrendService,
} from '#types/biosignal'
import type { AppSettings } from '#types/config'
import type {
    MemoryManager,
    SetupWorkerResponse,
    WorkerResponse,
} from '#types/service'
import type { SetupCacheResponse } from '#types/biosignal'
import { Log } from 'scoped-event-log'
import type { BufferRangeMove, MutexExportProperties } from 'asymmetric-io-mutex'

const SCOPE = 'TrendService'

type TrendComputationProps = {
    cancel: () => void
    name: string
    onEpochReady: (epoch: BiosignalTrendEpoch) => void
    reject: (reason: string) => void
    resolve: (value: number | undefined) => void
}

export default class TrendService extends GenericService implements BiosignalTrendService {
    protected _trendComputations = new Map<string, TrendComputationProps>()

    constructor (manager?: MemoryManager) {
        const getWorker = window.__EPICURRENTS__?.RUNTIME?.WORKERS.get('trend')
        const worker = getWorker ? getWorker() : new InlineTrendWorker()
        super(SCOPE, worker, false, manager)
        this._worker?.addEventListener('message', this.handleMessage.bind(this))
    }

    computeTrend (name: string, range?: number[]) {
        // Cancel any in-flight computation for the same name before starting a new one.
        const prior = this._trendComputations.get(name)
        if (prior) {
            prior.cancel()
            prior.reject('Superseded by a new computation.')
            this._trendComputations.delete(name)
        }
        let resolveFn!: (value: number | undefined) => void
        let rejectFn!:  (reason: string) => void
        const result = new Promise<number | undefined>((res, rej) => {
            resolveFn = res
            rejectFn  = rej
        })
        const props: TrendComputationProps = {
            cancel: () => {
                this._commissionWorker(
                    'cancel-trend-computation',
                    new Map([['name', name]])
                )
            },
            name,
            onEpochReady: () => {},
            reject: rejectFn,
            resolve: resolveFn,
        }
        this._trendComputations.set(name, props)
        const args = new Map<string, unknown>([['name', name]])
        if (range) {
            args.set('range', range)
        }
        this._commissionWorker('compute-trend', args)
        return {
            cancel: props.cancel,
            onEpochReady: (cb: (epoch: BiosignalTrendEpoch) => void) => {
                props.onEpochReady = cb
            },
            result,
        }
    }

    async handleMessage (message: WorkerResponse) {
        const data = message.data
        if (!data) {
            return false
        }
        // Forward log / settings-update messages to the generic handler first.
        if (super._handleWorkerUpdate(message)) {
            return true
        }
        // Out-of-band trend messages — no commission rn to match.
        if (data.action === 'trend-epoch') {
            const trendName = data.name as string
            this._trendComputations.get(trendName)?.onEpochReady(data.epoch as BiosignalTrendEpoch)
            return true
        }
        if (data.action === 'trend-complete') {
            const trendName = data.name as string
            const comp = this._trendComputations.get(trendName)
            comp?.resolve(typeof data.computedUpTo === 'number' ? data.computedUpTo : undefined)
            this._trendComputations.delete(trendName)
            return true
        }
        if (data.action === 'trend-cancelled') {
            this._trendComputations.delete(data.name as string)
            return true
        }
        if (data.action === 'trend-error') {
            const trendName = data.name as string
            const comp = this._trendComputations.get(trendName)
            // The reply is not obliged to name a cause, and the reject handler takes a reason, so
            // one stands in. Passing the field through unguarded rejects with `undefined`, which
            // reaches the awaiting caller as a failure that reports nothing.
            comp?.reject(data.error ?? 'Computing the trend failed in the worker.')
            this._trendComputations.delete(trendName)
            return true
        }
        // Fall back to commission-response handling (setup-worker, setup-trend, etc.).
        return this._handleWorkerCommission(message)
    }

    setInterruptions (interruptions: import('#types').SignalInterruptionMap) {
        if (!interruptions.size) {
            return
        }
        // Map is serialized as an array of [start, duration] pairs for postMessage.
        this._commissionWorker(
            'set-interruptions',
            new Map([['interruptions', [...interruptions.entries()]]])
        )
    }

    async setupTrend (
        name: string,
        derivation: BiosignalTrendDerivation,
        samplingRate: number,
        epochLength: number,
        options: {
            downsamplingMethod?: BiosignalDownsamplingMethod
            maxFreqHz?: number
            numeratorBand?: [number, number]
            denominatorBand?: [number, number]
            band?: [number, number]
            epochStep?: number
        } = {}
    ): Promise<SetupWorkerResponse> {
        const { downsamplingMethod = 'average', maxFreqHz, numeratorBand, denominatorBand, band, epochStep } = options
        const fields: [string, unknown][] = [
            ['derivation',         derivation],
            ['downsamplingMethod', downsamplingMethod],
            ['epochLength',        epochLength],
            ['name',               name],
            ['samplingRate',       samplingRate],
        ]
        if (maxFreqHz !== undefined)       fields.push(['maxFreqHz',       maxFreqHz])
        if (numeratorBand !== undefined)   fields.push(['numeratorBand',   numeratorBand])
        if (denominatorBand !== undefined) fields.push(['denominatorBand', denominatorBand])
        if (band !== undefined)            fields.push(['band',            band])
        if (epochStep !== undefined)       fields.push(['epochStep',       epochStep])
        const commission = this._commissionWorker('setup-trend', new Map(fields))
        return commission.promise as Promise<SetupWorkerResponse>
    }

    async setupWithCache (): Promise<SetupCacheResponse> {
        Log.error(`TrendService requires SharedArrayBuffer; use TrendWorkerSubstitute for the no-SAB path.`, SCOPE)
        return { success: false }
    }

    async setupWorker (
        inputProps: MutexExportProperties,
        dataDuration: number,
        recordingDuration: number,
        namespace: string,
        _settings?: AppSettings,
        signalModalities?: string[],
    ): Promise<SetupWorkerResponse> {
        this._initWaiters('setup-worker')
        const fields: [string, unknown][] = [
            ['dataDuration',      dataDuration],
            ['input',             inputProps],
            ['interruptions',     []],
            ['namespace',         namespace],
            ['recordingDuration', recordingDuration],
            // Send the clonable settings snapshot — reactive proxies cannot be
            // transferred via postMessage, _CLONABLE is a plain serialisable object.
            ['settings', window.__EPICURRENTS__?.RUNTIME?.SETTINGS._CLONABLE],
        ]
        if (signalModalities) {
            // Copy into a plain array — modalities likely originate from a reactive store.
            fields.push(['signalModalities', signalModalities.slice()])
        }
        const commission = this._commissionWorker('setup-worker', new Map(fields))
        return commission.promise as Promise<SetupWorkerResponse>
    }

    /**
     * Reposition the worker's input views after the source (reader) service's buffer region has
     * moved in a memory-manager rearrange. The trend service holds no managed allocation of its
     * own, so the manager cannot reach it through the managed-services loop — the owning
     * resource forwards the move here instead.
     * @param moves - Region moves performed in the rearrange, in 32-bit element indices.
     * @returns Promise that resolves true when the worker has acknowledged the reposition.
     */
    async shiftInputPositions (moves: BufferRangeMove[]): Promise<boolean> {
        const commission = this._commissionWorker(
            'set-buffer-range',
            new Map<string, unknown>([
                ['moves', moves],
            ])
        )
        try {
            await commission.promise
            return true
        } catch (e) {
            Log.error(`Repositioning trend input views failed: ${(e as Error)?.message ?? e}.`, SCOPE)
            return false
        }
    }
}
