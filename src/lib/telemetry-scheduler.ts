export type MqttQoS = 0 | 1 | 2;

export type AlertSeverity = 'info' | 'warning' | 'critical';

export type AlertCategory = 'gps' | 'engine' | 'diagnostics' | 'accident' | 'security';

export type AlertCondition = '>' | '<' | '==' | '!=';

export interface AlertEvaluationResult {
  severity: AlertSeverity;
  message: string;
  metric: string;
  actualValue: number;
  threshold: number;
}

export interface AlertRule {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly metric: string;
  readonly metricAliases?: readonly string[];
  readonly unit?: string;
  readonly condition: AlertCondition;
  readonly threshold: number;
  readonly severity: AlertSeverity;
  /** Canonical category; kept identical to `source` for backward compatibility. */
  readonly category: AlertCategory;
  /** Alias of `category` used by MQTT alert evaluation and UI consumers. */
  readonly source: AlertCategory;
  readonly enabled: boolean;
  readonly evaluate: (data: Record<string, unknown>) => AlertEvaluationResult | null;
}

export type TelemetryPriority = 'low' | 'normal' | 'high' | 'critical';

export interface GpsTelemetrySchedule {
  readonly key: 'GPS';
  readonly label: string;
  readonly qos: MqttQoS;
  readonly trigger: 'motion_adaptive';
  readonly priority: TelemetryPriority;
  readonly parkedIntervalMs: number;
  readonly movingIntervalMs: number;
  readonly movingThresholdMph: number;
  readonly deliveryRequirement: string;
}

export interface EngineTelemetrySchedule {
  readonly key: 'ENGINE';
  readonly label: string;
  readonly qos: MqttQoS;
  readonly trigger: 'periodic';
  readonly priority: TelemetryPriority;
  readonly intervalMs: number;
  readonly deliveryRequirement: string;
}

export interface DiagnosticsTelemetrySchedule {
  readonly key: 'DIAGNOSTICS';
  readonly label: string;
  readonly qos: MqttQoS;
  readonly trigger: 'on_occurrence';
  readonly priority: TelemetryPriority;
  readonly deliveryRequirement: string;
}

export interface AccidentTelemetrySchedule {
  readonly key: 'ACCIDENT';
  readonly label: string;
  readonly qos: MqttQoS;
  readonly trigger: 'immediate_event';
  readonly priority: TelemetryPriority;
  readonly retainAlert: boolean;
  readonly deliveryRequirement: string;
}

export interface BatchTelemetrySchedule {
  readonly key: 'BATCH';
  readonly label: string;
  readonly qos: MqttQoS;
  readonly trigger: 'buffered_batch';
  readonly priority: TelemetryPriority;
  readonly maxRecordsPerBatch: number;
  readonly deliveryRequirement: string;
}

export interface TelemetrySchedulesConfig {
  readonly GPS: GpsTelemetrySchedule;
  readonly ENGINE: EngineTelemetrySchedule;
  readonly DIAGNOSTICS: DiagnosticsTelemetrySchedule;
  readonly ACCIDENT: AccidentTelemetrySchedule;
  readonly BATCH: BatchTelemetrySchedule;
}

export type TelemetryScheduleKey = keyof TelemetrySchedulesConfig;

export const REQUIRED_TELEMETRY_SCHEDULE_KEYS: readonly TelemetryScheduleKey[] = Object.freeze([
  'GPS',
  'ENGINE',
  'DIAGNOSTICS',
  'ACCIDENT',
  'BATCH',
]);

/**
 * Authoritative telemetry schedule and MQTT QoS contract.
 *
 * QoS semantics:
 * - GPS uses QoS 0 (at-most-once) because frequent motion updates supersede prior samples.
 * - ENGINE, DIAGNOSTICS, ACCIDENT, and BATCH use QoS 1 (at-least-once) to align with
 *   MQTTVehicleTracker subscriptions/publishers and EMQX rules.
 * - Note: MQTT QoS (including QoS 2) is transport-level between client and broker; it does
 *   not by itself guarantee end-to-end exactly-once processing across downstream databases,
 *   edge functions, or emergency dispatch webhooks.
 */
export const TELEMETRY_SCHEDULES: Readonly<TelemetrySchedulesConfig> = Object.freeze({
  GPS: Object.freeze({
    key: 'GPS' as const,
    label: 'GPS Location',
    qos: 0 as MqttQoS,
    trigger: 'motion_adaptive' as const,
    priority: 'normal' as TelemetryPriority,
    parkedIntervalMs: 3600000, // 60 min (1 hr)
    movingIntervalMs: 30000, // 30 s
    movingThresholdMph: 3,
    deliveryRequirement: 'At-most-once transport delivery (QoS 0); periodic position updates supersede prior samples.',
  }),
  ENGINE: Object.freeze({
    key: 'ENGINE' as const,
    label: 'Engine Telemetry',
    qos: 1 as MqttQoS,
    trigger: 'periodic' as const,
    priority: 'normal' as TelemetryPriority,
    intervalMs: 900000, // 15 min
    deliveryRequirement: 'At-least-once transport delivery (QoS 1) for periodic OBD/engine snapshots.',
  }),
  DIAGNOSTICS: Object.freeze({
    key: 'DIAGNOSTICS' as const,
    label: 'Diagnostics',
    qos: 1 as MqttQoS,
    trigger: 'on_occurrence' as const,
    priority: 'high' as TelemetryPriority,
    deliveryRequirement: 'At-least-once transport delivery (QoS 1) triggered on DTC or sensor fault occurrence.',
  }),
  ACCIDENT: Object.freeze({
    key: 'ACCIDENT' as const,
    label: 'Accident Events',
    qos: 1 as MqttQoS,
    trigger: 'immediate_event' as const,
    priority: 'critical' as TelemetryPriority,
    retainAlert: true,
    deliveryRequirement:
      'At-least-once broker delivery (QoS 1, retained alerts); downstream backend persistence and dispatch rely on application-level deduplication.',
  }),
  BATCH: Object.freeze({
    key: 'BATCH' as const,
    label: 'Batch Upload',
    qos: 1 as MqttQoS,
    trigger: 'buffered_batch' as const,
    priority: 'low' as TelemetryPriority,
    maxRecordsPerBatch: 100, // Aligned with EMQX_POSTGRES_BRIDGE.resource_opts.batch_size
    deliveryRequirement: 'At-least-once transport delivery (QoS 1) for buffered historical telemetry batches.',
  }),
});

export interface MonitoringThresholdsConfig {
  /** Reference ceiling for speed alerts (mph). */
  readonly maxSpeedMph: number;
  /** Reference ceiling for engine coolant temperature (°C). */
  readonly maxCoolantTempC: number;
  /** Reference floor for 12V vehicle battery voltage (V). */
  readonly minBatteryVolts: number;
  /** Low device battery indicator threshold (%). */
  readonly lowBatteryPercent: number;
  /** Offline heartbeat timeout in seconds (canonical: 300s = 5 min). */
  readonly offlineTimeoutSeconds: number;
  /** Offline heartbeat timeout in milliseconds (`offlineTimeoutSeconds * 1000`). */
  readonly vehicleOfflineTimeoutMs: number;
  /** Advisory monitoring target aligned with EMQX receiveMaximum (messages). */
  readonly messageBacklogThreshold: number;
  /** Enforced per-vehicle rolling hourly bandwidth cap (bytes; 10 MiB). */
  readonly maxBandwidthPerVehiclePerHour: number;
  /** Enforced per-vehicle rolling per-minute message rate cap (msgs/min). */
  readonly maxMessagesPerVehiclePerMinute: number;
}

const OFFLINE_TIMEOUT_SECONDS = 300; // 5 minutes
const ONE_MIB_BYTES = 1024 * 1024;

export const MONITORING_THRESHOLDS: Readonly<MonitoringThresholdsConfig> = Object.freeze({
  maxSpeedMph: 85,
  maxCoolantTempC: 110,
  minBatteryVolts: 11.5,
  lowBatteryPercent: 15,
  offlineTimeoutSeconds: OFFLINE_TIMEOUT_SECONDS,
  vehicleOfflineTimeoutMs: OFFLINE_TIMEOUT_SECONDS * 1000,
  messageBacklogThreshold: 1000,
  maxBandwidthPerVehiclePerHour: 10 * ONE_MIB_BYTES, // 10 MiB / vehicle / hour
  maxMessagesPerVehiclePerMinute: 60,
});

export type ThresholdEnforcementMode = 'enforced' | 'monitoring_target';

export interface MonitoringThresholdDescriptor {
  readonly key: keyof MonitoringThresholdsConfig;
  readonly label: string;
  readonly enforcement: ThresholdEnforcementMode;
  readonly unit: string;
  readonly description: string;
}

export const MONITORING_THRESHOLD_DESCRIPTORS: Readonly<
  Record<
    'vehicleOfflineTimeoutMs' | 'messageBacklogThreshold' | 'maxBandwidthPerVehiclePerHour' | 'maxMessagesPerVehiclePerMinute',
    MonitoringThresholdDescriptor
  >
> = Object.freeze({
  vehicleOfflineTimeoutMs: Object.freeze({
    key: 'vehicleOfflineTimeoutMs',
    label: 'Offline Timeout',
    enforcement: 'enforced',
    unit: 'ms',
    description: 'Marks a linked device offline when last_ping exceeds this window.',
  }),
  messageBacklogThreshold: Object.freeze({
    key: 'messageBacklogThreshold',
    label: 'Message Backlog Target',
    enforcement: 'monitoring_target',
    unit: 'msgs',
    description: 'Advisory broker queue target aligned with EMQX receiveMaximum (not client-enforced).',
  }),
  maxBandwidthPerVehiclePerHour: Object.freeze({
    key: 'maxBandwidthPerVehiclePerHour',
    label: 'Max Bandwidth / Vehicle / Hour',
    enforcement: 'enforced',
    unit: 'bytes/hr',
    description: 'Enforced by checkTelemetryRateLimit() over a 1-hour sliding window per vehicle.',
  }),
  maxMessagesPerVehiclePerMinute: Object.freeze({
    key: 'maxMessagesPerVehiclePerMinute',
    label: 'Telemetry Rate Limit',
    enforcement: 'enforced',
    unit: 'msgs/min',
    description: 'Enforced by checkTelemetryRateLimit() over a 1-minute sliding window per vehicle.',
  }),
});

export interface AlertRuleDefinition {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly metric: string;
  readonly metricAliases?: readonly string[];
  readonly unit?: string;
  readonly condition: AlertCondition;
  readonly threshold: number;
  readonly severity: AlertSeverity;
  readonly category: AlertCategory;
  readonly enabled: boolean;
}

function extractNumericMetric(
  data: Record<string, unknown>,
  metric: string,
  aliases: readonly string[] = [],
): number | null {
  if (!data || typeof data !== 'object') return null;
  const candidateKeys = [metric, ...aliases];
  for (const key of candidateKeys) {
    const raw = data[key];
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return raw;
    }
    if (typeof raw === 'string' && raw.trim() !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return null;
}

export function evaluateAlertRule(
  rule: Pick<AlertRule, 'id' | 'name' | 'metric' | 'metricAliases' | 'unit' | 'condition' | 'threshold' | 'severity' | 'enabled'>,
  data: Record<string, unknown>,
): AlertEvaluationResult | null {
  if (!rule.enabled) return null;
  const actualValue = extractNumericMetric(data, rule.metric, rule.metricAliases);
  if (actualValue === null) return null;

  let triggered = false;
  switch (rule.condition) {
    case '>':
      triggered = actualValue > rule.threshold;
      break;
    case '<':
      triggered = actualValue < rule.threshold;
      break;
    case '==':
      triggered = actualValue === rule.threshold;
      break;
    case '!=':
      triggered = actualValue !== rule.threshold;
      break;
  }

  if (!triggered) return null;

  const suffix = rule.unit ? ` ${rule.unit}` : '';
  return {
    severity: rule.severity,
    message: `${rule.name}: ${rule.metric} ${actualValue}${suffix} (${rule.condition} ${rule.threshold}${suffix})`,
    metric: rule.metric,
    actualValue,
    threshold: rule.threshold,
  };
}

function createAlertRule(def: AlertRuleDefinition): AlertRule {
  const rule: AlertRule = {
    ...def,
    source: def.category,
    evaluate: (data: Record<string, unknown>) => evaluateAlertRule(rule, data),
  };
  return Object.freeze(rule);
}

export const ALERT_RULES: readonly AlertRule[] = Object.freeze([
  createAlertRule({
    id: 'rule-speed',
    name: 'Over Speeding',
    description: 'Triggers when reported GPS speed exceeds 80 mph.',
    metric: 'speed',
    metricAliases: ['speedMph', 'speed_mph'],
    unit: 'mph',
    condition: '>',
    threshold: 80,
    severity: 'warning',
    category: 'gps',
    enabled: true,
  }),
  createAlertRule({
    id: 'rule-temp',
    name: 'High Engine Temperature',
    description: 'Triggers when engine coolant temperature exceeds 105 °C.',
    metric: 'coolantTemp',
    metricAliases: ['coolant_temp', 'engineTemp', 'engine_temp'],
    unit: '°C',
    condition: '>',
    threshold: 105,
    severity: 'critical',
    category: 'engine',
    enabled: true,
  }),
  createAlertRule({
    id: 'rule-battery',
    name: 'Low Battery Voltage',
    description: 'Triggers when vehicle 12V battery voltage drops below 11.8 V.',
    metric: 'batteryVoltage',
    metricAliases: ['battery_voltage', 'batteryVolts'],
    unit: 'V',
    condition: '<',
    threshold: 11.8,
    severity: 'warning',
    category: 'engine',
    enabled: true,
  }),
]);

export interface LastWillConfig {
  readonly topic: string;
  readonly payload: string;
  readonly qos: MqttQoS;
  readonly retain: boolean;
}

export function getLastWillConfig(clientId: string): LastWillConfig {
  const safeClientId = clientId && clientId.trim().length > 0 ? clientId.trim() : 'unknown-client';
  return {
    topic: `rentmaikar/clients/${safeClientId}/status`,
    payload: JSON.stringify({ status: 'offline', timestamp: Date.now() }),
    qos: 1,
    retain: true,
  };
}

// ── Runtime Configuration Validation ────────────────────────

export function isValidMqttQoS(value: unknown): value is MqttQoS {
  return value === 0 || value === 1 || value === 2;
}

export interface TelemetryConfigValidationResult {
  readonly valid: boolean;
  readonly missingSchedules: TelemetryScheduleKey[];
  readonly invalidSchedules: TelemetryScheduleKey[];
  readonly missingThresholds: string[];
  readonly invalidAlertRuleIds: string[];
  readonly issues: string[];
}

export function validateTelemetryConfiguration(input?: {
  schedules?: Partial<Record<TelemetryScheduleKey, unknown>> | null;
  thresholds?: Partial<Record<keyof MonitoringThresholdsConfig, unknown>> | null;
  alertRules?: readonly unknown[] | null;
}): TelemetryConfigValidationResult {
  const schedules = input && 'schedules' in input ? input.schedules : TELEMETRY_SCHEDULES;
  const thresholds = input && 'thresholds' in input ? input.thresholds : MONITORING_THRESHOLDS;
  const alertRules = input && 'alertRules' in input ? input.alertRules : ALERT_RULES;

  const missingSchedules: TelemetryScheduleKey[] = [];
  const invalidSchedules: TelemetryScheduleKey[] = [];
  const missingThresholds: string[] = [];
  const invalidAlertRuleIds: string[] = [];
  const issues: string[] = [];

  for (const key of REQUIRED_TELEMETRY_SCHEDULE_KEYS) {
    const entry = schedules && typeof schedules === 'object' ? (schedules as Record<string, unknown>)[key] : undefined;
    if (!entry || typeof entry !== 'object') {
      missingSchedules.push(key);
      issues.push(`Missing TELEMETRY_SCHEDULES.${key} configuration.`);
      continue;
    }

    const rec = entry as Record<string, unknown>;
    let scheduleValid = isValidMqttQoS(rec.qos);
    if (!scheduleValid) {
      issues.push(`TELEMETRY_SCHEDULES.${key}.qos must be 0, 1, or 2.`);
    }

    if (key === 'GPS') {
      if (
        typeof rec.parkedIntervalMs !== 'number' ||
        rec.parkedIntervalMs <= 0 ||
        typeof rec.movingIntervalMs !== 'number' ||
        rec.movingIntervalMs <= 0 ||
        typeof rec.movingThresholdMph !== 'number' ||
        rec.movingThresholdMph < 0
      ) {
        scheduleValid = false;
        issues.push('TELEMETRY_SCHEDULES.GPS has invalid interval or motion threshold values.');
      }
    } else if (key === 'ENGINE') {
      if (typeof rec.intervalMs !== 'number' || rec.intervalMs <= 0) {
        scheduleValid = false;
        issues.push('TELEMETRY_SCHEDULES.ENGINE.intervalMs must be a positive number.');
      }
    } else if (key === 'BATCH') {
      if (typeof rec.maxRecordsPerBatch !== 'number' || rec.maxRecordsPerBatch <= 0) {
        scheduleValid = false;
        issues.push('TELEMETRY_SCHEDULES.BATCH.maxRecordsPerBatch must be a positive number.');
      }
    }

    if (!scheduleValid) {
      invalidSchedules.push(key);
    }
  }

  const requiredThresholdKeys: readonly (keyof MonitoringThresholdsConfig)[] = [
    'maxSpeedMph',
    'maxCoolantTempC',
    'minBatteryVolts',
    'lowBatteryPercent',
    'offlineTimeoutSeconds',
    'vehicleOfflineTimeoutMs',
    'messageBacklogThreshold',
    'maxBandwidthPerVehiclePerHour',
    'maxMessagesPerVehiclePerMinute',
  ];

  for (const key of requiredThresholdKeys) {
    const value = thresholds && typeof thresholds === 'object' ? (thresholds as Record<string, unknown>)[key] : undefined;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      missingThresholds.push(key);
      issues.push(`MONITORING_THRESHOLDS.${key} must be a positive finite number.`);
    }
  }

  if (
    thresholds &&
    typeof thresholds.offlineTimeoutSeconds === 'number' &&
    typeof thresholds.vehicleOfflineTimeoutMs === 'number' &&
    thresholds.vehicleOfflineTimeoutMs !== thresholds.offlineTimeoutSeconds * 1000
  ) {
    issues.push('MONITORING_THRESHOLDS.vehicleOfflineTimeoutMs must equal offlineTimeoutSeconds * 1000.');
  }

  if (!Array.isArray(alertRules)) {
    issues.push('ALERT_RULES must be an array.');
  } else {
    for (const rawRule of alertRules) {
      const rule = rawRule as Partial<AlertRule> | null | undefined;
      const ruleId = rule && typeof rule.id === 'string' ? rule.id : 'unknown-rule';
      if (
        !rule ||
        typeof rule.id !== 'string' ||
        typeof rule.name !== 'string' ||
        typeof rule.description !== 'string' ||
        typeof rule.metric !== 'string' ||
        typeof rule.threshold !== 'number' ||
        !Number.isFinite(rule.threshold) ||
        typeof rule.enabled !== 'boolean' ||
        typeof rule.category !== 'string' ||
        typeof rule.source !== 'string' ||
        rule.category !== rule.source ||
        typeof rule.evaluate !== 'function'
      ) {
        invalidAlertRuleIds.push(ruleId);
        issues.push(`ALERT_RULES entry "${ruleId}" violates the AlertRule contract.`);
      }
    }
  }

  return {
    valid: issues.length === 0,
    missingSchedules,
    invalidSchedules,
    missingThresholds,
    invalidAlertRuleIds,
    issues,
  };
}

// ── Per-Vehicle Sliding Window Rate Limiter ─────────────────

interface VehicleRateWindow {
  minuteTimestamps: number[];
  hourBytes: Array<{ ts: number; bytes: number }>;
  totalHourBytes: number;
}

const ONE_MINUTE_MS = 60_000;
const ONE_HOUR_MS = 3_600_000;
const vehicleRateWindows = new Map<string, VehicleRateWindow>();

export function resetTelemetryRateLimit(vehicleId?: string): void {
  if (vehicleId) {
    vehicleRateWindows.delete(vehicleId);
  } else {
    vehicleRateWindows.clear();
  }
}

export function checkTelemetryRateLimit(
  vehicleId: string,
  messageBytes: number,
  nowMs: number = Date.now(),
): { allowed: boolean; reason?: string } {
  const safeBytes = Number.isFinite(messageBytes) && messageBytes > 0 ? messageBytes : 0;
  let state = vehicleRateWindows.get(vehicleId);
  if (!state) {
    state = { minuteTimestamps: [], hourBytes: [], totalHourBytes: 0 };
    vehicleRateWindows.set(vehicleId, state);
  }

  const minuteCutoff = nowMs - ONE_MINUTE_MS;
  while (state.minuteTimestamps.length > 0 && state.minuteTimestamps[0] <= minuteCutoff) {
    state.minuteTimestamps.shift();
  }

  const hourCutoff = nowMs - ONE_HOUR_MS;
  while (state.hourBytes.length > 0 && state.hourBytes[0].ts <= hourCutoff) {
    const expired = state.hourBytes.shift();
    if (expired) {
      state.totalHourBytes = Math.max(0, state.totalHourBytes - expired.bytes);
    }
  }

  if (state.minuteTimestamps.length >= MONITORING_THRESHOLDS.maxMessagesPerVehiclePerMinute) {
    return {
      allowed: false,
      reason: `Exceeded ${MONITORING_THRESHOLDS.maxMessagesPerVehiclePerMinute} messages/min for ${vehicleId}`,
    };
  }

  if (state.totalHourBytes + safeBytes > MONITORING_THRESHOLDS.maxBandwidthPerVehiclePerHour) {
    return {
      allowed: false,
      reason: `Exceeded ${MONITORING_THRESHOLDS.maxBandwidthPerVehiclePerHour} bytes/hour for ${vehicleId}`,
    };
  }

  state.minuteTimestamps.push(nowMs);
  state.hourBytes.push({ ts: nowMs, bytes: safeBytes });
  state.totalHourBytes += safeBytes;

  return { allowed: true };
}

// ── Telemetry Scheduler ─────────────────────────────────────

class TelemetryScheduler {
  private timers = new Map<string, ReturnType<typeof setInterval>>();

  startGpsSchedule(vehicleId: string, callback: () => void, isMoving: boolean = false) {
    this.stopGpsSchedule(vehicleId);
    const interval = isMoving ? TELEMETRY_SCHEDULES.GPS.movingIntervalMs : TELEMETRY_SCHEDULES.GPS.parkedIntervalMs;
    const timer = setInterval(callback, interval);
    this.timers.set(`gps-${vehicleId}`, timer);
  }

  stopGpsSchedule(vehicleId: string) {
    const key = `gps-${vehicleId}`;
    const timer = this.timers.get(key);
    if (timer !== undefined) {
      clearInterval(timer);
      this.timers.delete(key);
    }
  }

  updateGpsMotionState(vehicleId: string, isMoving: boolean, callback: () => void) {
    this.startGpsSchedule(vehicleId, callback, isMoving);
  }

  startEngineSchedule(vehicleId: string, callback: () => void) {
    this.stopEngineSchedule(vehicleId);
    const timer = setInterval(callback, TELEMETRY_SCHEDULES.ENGINE.intervalMs);
    this.timers.set(`engine-${vehicleId}`, timer);
  }

  stopEngineSchedule(vehicleId: string) {
    const key = `engine-${vehicleId}`;
    const timer = this.timers.get(key);
    if (timer !== undefined) {
      clearInterval(timer);
      this.timers.delete(key);
    }
  }

  recordDiagnosticEvent(_vehicleId: string) {
    // Diagnostic events are reported on occurrence (no polling interval timer)
  }

  stopAllForVehicle(vehicleId: string) {
    this.stopGpsSchedule(vehicleId);
    this.stopEngineSchedule(vehicleId);
  }

  stopAll() {
    for (const timer of this.timers.values()) {
      clearInterval(timer);
    }
    this.timers.clear();
  }

  getScheduleStatus(vehicleId: string) {
    return {
      gpsActive: this.timers.has(`gps-${vehicleId}`),
      engineActive: this.timers.has(`engine-${vehicleId}`),
    };
  }
}

export const telemetryScheduler = new TelemetryScheduler();
