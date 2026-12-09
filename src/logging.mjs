import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchLogRecordProcessor, LoggerProvider } from '@opentelemetry/sdk-logs';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';

const severity = { DEBUG: 5, INFO: 9, WARN: 13, ERROR: 17 };
const threshold = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 };

export function errorFields(error) {
  return { error_type: error?.name ?? 'Error', error_code: error?.code };
}

export function createLogger({
  level = process.env.LOG_LEVEL ?? 'INFO',
  serviceName = process.env.OTEL_SERVICE_NAME ?? 'hocuspocus-postgres',
  write = record => process.stdout.write(JSON.stringify(record) + '\n'),
} = {}) {
  let provider;
  let otel;
  const enabled = process.env.SIGNOZ_ENABLED ?? 'false';
  if (!['true', 'false'].includes(enabled)) throw new Error('SIGNOZ_ENABLED must be true or false');
  if (enabled === 'true') {
    if (!process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT && !process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
      throw new Error('Configure the SigNoz OTLP endpoint');
    }
    const login = process.env.SIGNOZ_LOGIN ?? '';
    const password = process.env.SIGNOZ_PASSWORD ?? '';
    if (Boolean(login) !== Boolean(password) || login.includes(':')) {
      throw new Error('Configure both SIGNOZ_LOGIN and SIGNOZ_PASSWORD; login cannot contain a colon');
    }
    // Credentials belong to the OTLP proxy/collector, not the SigNoz UI.
    const headers = login ? { Authorization: 'Basic ' + Buffer.from(login + ':' + password).toString('base64') } : undefined;
    const exporter = new OTLPLogExporter({ headers });
    const observedExporter = {
      export(records, callback) {
        exporter.export(records, result => {
          if (result.code !== 0) {
            // Сбой пишем в stdout, чтобы не зациклить его через тот же экспортёр.
            write({
              timestamp: new Date().toISOString(), level: 'WARN', event: 'otlp.export_failed',
              ...errorFields(result.error),
            });
          }
          callback(result);
        });
      },
      shutdown: () => exporter.shutdown(),
      forceFlush: () => exporter.forceFlush(),
    };
    provider = new LoggerProvider({
      resource: resourceFromAttributes({ 'service.name': serviceName }),
      processors: [new BatchLogRecordProcessor({
        exporter: observedExporter, maxQueueSize: 2048, maxExportBatchSize: 256, scheduledDelayMillis: 1000,
      })],
    });
    otel = provider.getLogger(serviceName);
  }

  function log(severityText, event, fields = {}) {
    if (threshold[severityText] < (threshold[level.toUpperCase()] ?? threshold.INFO)) return;
    // Логируем только переданные полями метаданные. Токены, body и SQL-параметры сюда не передаются.
    const attributes = Object.fromEntries(Object.entries(fields)
      .filter(([, value]) => value !== undefined && value !== null));
    const timestamp = new Date();
    write({ timestamp: timestamp.toISOString(), level: severityText, event, ...attributes });
    otel?.emit({
      timestamp,
      severityText,
      severityNumber: severity[severityText],
      body: event,
      attributes,
    });
  }

  return {
    debug: (event, fields) => log('DEBUG', event, fields),
    info: (event, fields) => log('INFO', event, fields),
    warn: (event, fields) => log('WARN', event, fields),
    error: (event, fields) => log('ERROR', event, fields),
    async close() {
      try {
        await provider?.shutdown();
      } catch {
        write({ timestamp: new Date().toISOString(), level: 'WARN', event: 'otlp.shutdown_failed' });
      }
    },
  };
}

export function actorFields(actor) {
  return { actor_id: actor?.id, actor_name: actor?.name ?? actor?.id, actor_role: actor?.role };
}
