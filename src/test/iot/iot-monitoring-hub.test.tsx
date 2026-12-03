import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  TELEMETRY_SCHEDULES,
  MONITORING_THRESHOLDS,
  ALERT_RULES,
  REQUIRED_TELEMETRY_SCHEDULE_KEYS,
  getLastWillConfig,
  isValidMqttQoS,
  validateTelemetryConfiguration,
  checkTelemetryRateLimit,
  resetTelemetryRateLimit,
} from '@/lib/telemetry-scheduler';
import {
  EMQX_SHARED_SUBSCRIPTIONS,
  getEMQXClientConfig,
  buildEMQXConnectOptions,
} from '@/lib/emqx-config';

// ── Mocks for MQTT & Supabase ──────────────────────────────

const mqttMocks = vi.hoisted(() => {
  const handlers: Record<string, ((...args: unknown[]) => void)[]> = {};
  const client = {
    on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      handlers[event] = handlers[event] ?? [];
      handlers[event].push(cb);
      return client;
    }),
    subscribe: vi.fn((_topic: string, _opts?: unknown, cb?: (err?: Error | null) => void) => {
      if (typeof _opts === 'function') _opts(null);
      else if (typeof cb === 'function') cb(null);
      return client;
    }),
    publish: vi.fn((_topic: string, _payload: string, _opts?: unknown, cb?: (err?: Error | null) => void) => {
      if (typeof _opts === 'function') _opts(null);
      else if (typeof cb === 'function') cb(null);
      return client;
    }),
    end: vi.fn(),
  };
  const connect = vi.fn(() => client);
  const reset = () => {
    for (const k of Object.keys(handlers)) delete handlers[k];
    client.on.mockClear();
    client.subscribe.mockClear();
    client.publish.mockClear();
    client.end.mockClear();
    connect.mockClear();
  };
  return { handlers, client, connect, reset };
});

vi.mock('mqtt', () => ({
  default: { connect: mqttMocks.connect },
  connect: mqttMocks.connect,
}));

vi.mock('@/integrations/supabase/client', () => {
  const makeQueryChain = (rows: unknown[] = []) => ({
    select: vi.fn().mockReturnThis(),
    insert: vi.fn().mockResolvedValue({ data: null, error: null }),
    update: vi.fn().mockReturnThis(),
    delete: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    neq: vi.fn().mockReturnThis(),
    in: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    single: vi.fn().mockResolvedValue({ data: null, error: null }),
    maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    then: vi.fn().mockImplementation((fn: (res: { data: unknown[]; error: null }) => unknown) =>
      Promise.resolve(fn({ data: rows, error: null })),
    ),
  });

  return {
    supabase: {
      auth: {
        getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'admin-1', email: 'admin@rentmaikar.com' } } }),
        getSession: vi.fn().mockResolvedValue({ data: { session: null } }),
        onAuthStateChange: vi.fn().mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } }),
      },
      from: vi.fn((table: string) => {
        if (table === 'iot_devices') {
          return makeQueryChain([
            {
              id: 'dev-1',
              serial_number: 'SN-001',
              vehicle_id: 'veh-1234567890',
              status: 'active',
              battery_level: 82,
              signal_strength: 90,
              last_ping: new Date().toISOString(),
              is_linked: true,
              device_model: 'Teltonika FMB920',
            },
            {
              id: 'dev-2',
              serial_number: 'SN-002',
              vehicle_id: 'veh-9876543210',
              status: 'active',
              battery_level: 10,
              signal_strength: 30,
              last_ping: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
              is_linked: true,
              device_model: 'Teltonika FMB920',
            },
          ]);
        }
        return makeQueryChain([]);
      }),
      functions: {
        invoke: vi.fn().mockResolvedValue({ data: { ok: true }, error: null }),
      },
      rpc: vi.fn().mockResolvedValue({ data: null, error: null }),
      channel: vi.fn().mockReturnValue({
        on: vi.fn().mockReturnThis(),
        subscribe: vi.fn().mockReturnThis(),
      }),
      removeChannel: vi.fn(),
    },
  };
});

// Mock heavyweight child sub-panels so IoTMonitoringHub tab tests isolate the hub itself
vi.mock('@/components/admin/TelemetryProviderSwitch', () => ({
  TelemetryProviderSwitch: () => <div data-testid="telemetry-provider-switch">TelemetryProviderSwitch</div>,
}));
vi.mock('@/components/admin/EmqxSecretRotationPanel', () => ({
  EmqxSecretRotationPanel: () => <div data-testid="emqx-secret-rotation">EmqxSecretRotationPanel</div>,
}));
vi.mock('@/components/admin/EmqxEndpointSettings', () => ({
  EmqxEndpointSettings: () => <div data-testid="emqx-endpoint-settings">EmqxEndpointSettings</div>,
}));
vi.mock('@/components/admin/EmqxBrokerStatusCard', () => ({
  EmqxBrokerStatusCard: () => <div data-testid="emqx-broker-status">EmqxBrokerStatusCard</div>,
}));
vi.mock('@/components/admin/EmqxLiveMetricsPanel', () => ({
  EmqxLiveMetricsPanel: () => <div data-testid="emqx-live-metrics">EmqxLiveMetricsPanel</div>,
}));
vi.mock('@/components/admin/ServerOrchestratorStatusCard', () => ({
  ServerOrchestratorStatusCard: () => <div data-testid="server-orchestrator-status">ServerOrchestratorStatusCard</div>,
}));
vi.mock('@/components/admin/TraccarLiveMap', () => ({
  default: () => <div data-testid="traccar-live-map">TraccarLiveMap</div>,
}));
vi.mock('@/components/admin/IoTSimCardsPanel', () => ({
  IoTSimCardsPanel: () => <div data-testid="iot-sim-cards">IoTSimCardsPanel</div>,
}));

import { IoTMonitoringHub } from '@/components/admin/IoTMonitoringHub';
import { SectionErrorBoundary } from '@/components/admin/SectionErrorBoundary';
import { mqttTracker } from '@/lib/mqtt-client';

describe('ERP IoT Monitoring Hub & Telemetry Configuration Remediation', () => {
  beforeEach(() => {
    mqttMocks.reset();
    resetTelemetryRateLimit();
  });

  afterEach(() => {
    mqttTracker.disconnect();
    resetTelemetryRateLimit();
  });

  // ── Test A: Configuration completeness ────────────────────
  it('Test A: defines all required TELEMETRY_SCHEDULES categories and passes runtime validation', () => {
    for (const key of REQUIRED_TELEMETRY_SCHEDULE_KEYS) {
      expect(TELEMETRY_SCHEDULES[key]).toBeDefined();
      expect(TELEMETRY_SCHEDULES[key].key).toBe(key);
      expect(TELEMETRY_SCHEDULES[key].label.length).toBeGreaterThan(0);
      expect(TELEMETRY_SCHEDULES[key].deliveryRequirement.length).toBeGreaterThan(0);
    }

    expect(TELEMETRY_SCHEDULES.GPS.parkedIntervalMs).toBe(3_600_000);
    expect(TELEMETRY_SCHEDULES.GPS.movingIntervalMs).toBe(30_000);
    expect(TELEMETRY_SCHEDULES.GPS.movingThresholdMph).toBe(3);
    expect(TELEMETRY_SCHEDULES.ENGINE.intervalMs).toBe(900_000);
    expect(TELEMETRY_SCHEDULES.DIAGNOSTICS.trigger).toBe('on_occurrence');
    expect(TELEMETRY_SCHEDULES.ACCIDENT.trigger).toBe('immediate_event');
    expect(TELEMETRY_SCHEDULES.ACCIDENT.retainAlert).toBe(true);
    expect(TELEMETRY_SCHEDULES.BATCH.maxRecordsPerBatch).toBe(100);

    const validation = validateTelemetryConfiguration();
    expect(validation.valid).toBe(true);
    expect(validation.issues).toEqual([]);
  });

  // ── Test B: QoS validity ──────────────────────────────────
  it('Test B: enforces valid MQTT QoS (0 | 1 | 2) across schedules and LWT without claiming end-to-end exactly-once', () => {
    for (const key of REQUIRED_TELEMETRY_SCHEDULE_KEYS) {
      const qos = TELEMETRY_SCHEDULES[key].qos;
      expect(isValidMqttQoS(qos)).toBe(true);
    }

    expect(TELEMETRY_SCHEDULES.GPS.qos).toBe(0);
    expect(TELEMETRY_SCHEDULES.ENGINE.qos).toBe(1);
    expect(TELEMETRY_SCHEDULES.DIAGNOSTICS.qos).toBe(1);
    expect(TELEMETRY_SCHEDULES.ACCIDENT.qos).toBe(1);
    expect(TELEMETRY_SCHEDULES.BATCH.qos).toBe(1);
    expect(TELEMETRY_SCHEDULES.ACCIDENT.deliveryRequirement.toLowerCase()).not.toContain('exactly-once');

    const lwt = getLastWillConfig('fleet-monitor');
    expect(isValidMqttQoS(lwt.qos)).toBe(true);
    expect(lwt.qos).toBe(1);
    expect(lwt.retain).toBe(true);
    expect(lwt.topic).toBe('rentmaikar/clients/fleet-monitor/status');

    expect(isValidMqttQoS(3)).toBe(false);
    expect(isValidMqttQoS(undefined)).toBe(false);
  });

  // ── Test C: Threshold contract & unit consistency ─────────
  it('Test C: maintains consistent MONITORING_THRESHOLDS units and enforces sliding-window rate limits', () => {
    expect(MONITORING_THRESHOLDS.vehicleOfflineTimeoutMs).toBe(MONITORING_THRESHOLDS.offlineTimeoutSeconds * 1000);
    expect(MONITORING_THRESHOLDS.offlineTimeoutSeconds).toBe(300);
    expect(MONITORING_THRESHOLDS.vehicleOfflineTimeoutMs).toBe(300_000);
    expect(MONITORING_THRESHOLDS.messageBacklogThreshold).toBe(getEMQXClientConfig('production').receiveMaximum);
    expect(MONITORING_THRESHOLDS.maxBandwidthPerVehiclePerHour).toBe(10 * 1024 * 1024);
    expect(MONITORING_THRESHOLDS.maxMessagesPerVehiclePerMinute).toBe(60);
    expect(MONITORING_THRESHOLDS.maxSpeedMph).toBe(85);
    expect(MONITORING_THRESHOLDS.maxCoolantTempC).toBe(110);
    expect(MONITORING_THRESHOLDS.minBatteryVolts).toBe(11.5);

    const baseTime = 1_700_000_000_000;
    for (let i = 0; i < MONITORING_THRESHOLDS.maxMessagesPerVehiclePerMinute; i++) {
      expect(checkTelemetryRateLimit('veh-rate', 128, baseTime + i * 100).allowed).toBe(true);
    }
    const blockedMsg = checkTelemetryRateLimit('veh-rate', 128, baseTime + 10_000);
    expect(blockedMsg.allowed).toBe(false);
    expect(blockedMsg.reason).toContain('messages/min');

    // After 1 minute window expires, messages are allowed again
    expect(checkTelemetryRateLimit('veh-rate', 128, baseTime + 61_000).allowed).toBe(true);

    // Hourly bandwidth enforcement
    const overBandwidth = checkTelemetryRateLimit(
      'veh-bw',
      MONITORING_THRESHOLDS.maxBandwidthPerVehiclePerHour + 1,
      baseTime,
    );
    expect(overBandwidth.allowed).toBe(false);
    expect(overBandwidth.reason).toContain('bytes/hour');
  });

  // ── Test D: Alert rules contract ──────────────────────────
  it('Test D: enforces unified ALERT_RULES schema and working runtime evaluators', () => {
    expect(ALERT_RULES.length).toBeGreaterThanOrEqual(3);
    for (const rule of ALERT_RULES) {
      expect(rule.category).toBe(rule.source);
      expect(typeof rule.description).toBe('string');
      expect(rule.description.length).toBeGreaterThan(0);
      expect(typeof rule.enabled).toBe('boolean');
      expect(typeof rule.evaluate).toBe('function');
    }

    const speedRule = ALERT_RULES.find((r) => r.id === 'rule-speed')!;
    expect(speedRule.evaluate({ speed: 80 })).toBeNull();
    expect(speedRule.evaluate({ speed: 92 })?.severity).toBe('warning');

    const tempRule = ALERT_RULES.find((r) => r.id === 'rule-temp')!;
    expect(tempRule.evaluate({ coolantTemp: 100 })).toBeNull();
    expect(tempRule.evaluate({ coolantTemp: 112 })?.severity).toBe('critical');
    expect(tempRule.evaluate({ engineTemp: 109 })?.severity).toBe('critical');

    const batteryRule = ALERT_RULES.find((r) => r.id === 'rule-battery')!;
    expect(batteryRule.evaluate({ batteryVoltage: 12.4 })).toBeNull();
    expect(batteryRule.evaluate({ batteryVoltage: 11.2 })?.severity).toBe('warning');
  });

  // ── Test E: Component render across all tabs ──────────────
  it('Test E: renders IoTMonitoringHub across all tabs without throwing TypeError or NaN values', async () => {
    const user = userEvent.setup();
    const { container } = render(<IoTMonitoringHub />);

    await waitFor(() => {
      expect(screen.getByText('IoT Monitoring Hub')).toBeInTheDocument();
    });

    // Overview tab: SN-001 online, SN-002 offline (10 min > 5 min timeout)
    expect(screen.getByText('SN-001')).toBeInTheDocument();
    expect(screen.getByText('SN-002')).toBeInTheDocument();

    // Schedules & QoS tab — previously threw Cannot read properties of undefined (reading 'qos')
    await user.click(screen.getByRole('tab', { name: /Schedules & QoS/i }));
    expect(screen.getByText('GPS Location')).toBeInTheDocument();
    expect(screen.getByText('Engine Telemetry')).toBeInTheDocument();
    expect(screen.getByText('Diagnostics')).toBeInTheDocument();
    expect(screen.getByText('Accident Events')).toBeInTheDocument();
    expect(screen.getByText('Batch Upload')).toBeInTheDocument();
    expect(screen.getByText('QoS 0')).toBeInTheDocument();
    expect(screen.getByText('Max 100 records per batch')).toBeInTheDocument();
    expect(screen.getByText('5 min')).toBeInTheDocument();
    expect(screen.getByText('10 MB')).toBeInTheDocument();
    expect(screen.getByText('60 msgs/min')).toBeInTheDocument();
    expect(screen.getByText('24 hours')).toBeInTheDocument();
    expect(container.textContent).not.toContain('NaN');
    expect(container.textContent).not.toContain('Exactly-once');

    // Alert Rules tab
    await user.click(screen.getByRole('tab', { name: /Alert Rules/i }));
    expect(screen.getByText('Over Speeding')).toBeInTheDocument();
    expect(screen.getByText('High Engine Temperature')).toBeInTheDocument();
    expect(screen.getByText('Low Battery Voltage')).toBeInTheDocument();

    // Remaining tabs
    await user.click(screen.getByRole('tab', { name: /Telemetry Feed/i }));
    expect(screen.getByText('Live Telemetry Feed')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /Accident Alerts/i }));
    expect(screen.getByText('MQTT Accident Topic Hierarchy')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /EMQX Broker/i }));
    expect(screen.getByText('EMQX Broker Configuration')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /Data Retention/i }));
    expect(screen.getByText('Tiered Data Retention Strategy')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /Providers & SIMs/i }));
    expect(screen.getByTestId('telemetry-provider-switch')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /Live Map/i }));
    expect(screen.getByTestId('traccar-live-map')).toBeInTheDocument();
  });

  // ── Test F: Missing configuration resilience ──────────────
  it('Test F: renders controlled configuration-unavailable states instead of crashing when optional/partial config is missing', async () => {
    const user = userEvent.setup();
    render(
      <IoTMonitoringHub
        telemetryConfig={{
          schedules: { GPS: TELEMETRY_SCHEDULES.GPS },
          thresholds: null,
          alertRules: null,
          emqxSessionConfig: null,
          lastWillConfig: null,
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('IoT Monitoring Hub')).toBeInTheDocument();
    });

    await user.click(screen.getByRole('tab', { name: /Schedules & QoS/i }));
    expect(screen.getByText(/Partial Telemetry Configuration — Configuration Unavailable/i)).toBeInTheDocument();
    expect(screen.getByText(/Diagnostics Schedule — Configuration Unavailable/i)).toBeInTheDocument();
    expect(screen.getByText(/Accident Events Schedule — Configuration Unavailable/i)).toBeInTheDocument();
    expect(screen.getByText(/Batch Upload Schedule — Configuration Unavailable/i)).toBeInTheDocument();
    expect(screen.getByText(/Monitoring Thresholds — Configuration Unavailable/i)).toBeInTheDocument();
    expect(screen.getByText(/Session & LWT Configuration — Configuration Unavailable/i)).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /Alert Rules/i }));
    expect(screen.getByText(/Alert Rules — Configuration Unavailable/i)).toBeInTheDocument();
  });

  // ── Test G: MQTT regression ───────────────────────────────
  it('Test G: preserves MQTT/EMQX connection, LWT, subscriptions, and authoritative QoS publishing', async () => {
    const connectPromise = mqttTracker.connect();
    expect(mqttMocks.connect).toHaveBeenCalledTimes(1);

    const [brokerUrl, connectOpts] = mqttMocks.connect.mock.calls[0] as unknown as [
      string,
      { clean: boolean; protocolVersion: number; will: { topic: string; qos: number; retain: boolean } },
    ];
    const expectedEmqx = buildEMQXConnectOptions('production');
    expect(brokerUrl).toBe(expectedEmqx.brokerUrl);
    expect(connectOpts.clean).toBe(false);
    expect(connectOpts.protocolVersion).toBe(5);
    expect(connectOpts.will.topic).toBe('rentmaikar/clients/fleet-monitor/status');
    expect(connectOpts.will.qos).toBe(getLastWillConfig('fleet-monitor').qos);
    expect(connectOpts.will.retain).toBe(true);

    mqttMocks.handlers.connect?.forEach((cb) => cb());
    await connectPromise;
    expect(mqttTracker.getConnectionStatus()).toBe(true);

    const subCalls = mqttMocks.client.subscribe.mock.calls as Array<[string, { qos?: number }]>;
    const gpsSub = subCalls.find(([topic]) => topic === EMQX_SHARED_SUBSCRIPTIONS.FLEET_MONITOR.topics[0]);
    expect(gpsSub?.[1]?.qos).toBe(TELEMETRY_SCHEDULES.GPS.qos);
    const engineSub = subCalls.find(([topic]) => topic === EMQX_SHARED_SUBSCRIPTIONS.FLEET_MONITOR.topics[1]);
    expect(engineSub?.[1]?.qos).toBe(TELEMETRY_SCHEDULES.ENGINE.qos);
    const accidentSub = subCalls.find(([topic]) => topic === EMQX_SHARED_SUBSCRIPTIONS.ACCIDENT_RESPONDER.topics[0]);
    expect(accidentSub?.[1]?.qos).toBe(TELEMETRY_SCHEDULES.ACCIDENT.qos);

    await mqttTracker.requestDiagnosticReport('veh-test-1');
    const pubCalls = mqttMocks.client.publish.mock.calls as Array<[string, string, { qos?: number }]>;
    const diagPub = pubCalls.find(([topic, payload]) =>
      topic === 'rentmaikar/vehicles/veh-test-1/commands' && payload.includes('report_diagnostics'),
    );
    expect(diagPub?.[2]?.qos).toBe(TELEMETRY_SCHEDULES.DIAGNOSTICS.qos);

    const alertSpy = vi.fn();
    const unsubAlert = mqttTracker.onAlert(alertSpy);
    mqttMocks.handlers.message?.forEach((cb) =>
      cb(
        'rentmaikar/vehicles/veh-test-1/telemetry/gps',
        Buffer.from(JSON.stringify({ lat: 38.9, lng: -77.0, speed: 95 })),
      ),
    );
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy.mock.calls[0][1].id).toBe('rule-speed');
    unsubAlert();
  });

  // ── Test H: ERP isolation ─────────────────────────────────
  it('Test H: mounts IoTMonitoringHub inside ERP SectionErrorBoundary without crashing and isolates injected ERP faults from sibling sections', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const healthy = render(
      <div>
        <SectionErrorBoundary section="ERP">
          <IoTMonitoringHub />
        </SectionErrorBoundary>
        <SectionErrorBoundary section="CRM">
          <div data-testid="sibling-crm-healthy">CRM Operational</div>
        </SectionErrorBoundary>
        <SectionErrorBoundary section="Support">
          <div data-testid="sibling-support-healthy">Support Operational</div>
        </SectionErrorBoundary>
      </div>,
    );

    await waitFor(() => {
      expect(screen.getByText('IoT Monitoring Hub')).toBeInTheDocument();
    });
    expect(healthy.container.textContent).not.toContain('ERP Section Temporarily Unavailable');
    expect(screen.getByTestId('sibling-crm-healthy')).toHaveTextContent('CRM Operational');
    expect(screen.getByTestId('sibling-support-healthy')).toHaveTextContent('Support Operational');
    healthy.unmount();

    const CrashingErpChild = () => {
      throw new Error('Injected ERP fault');
    };
    const isolated = render(
      <div>
        <SectionErrorBoundary section="ERP">
          <CrashingErpChild />
        </SectionErrorBoundary>
        <SectionErrorBoundary section="CRM">
          <div data-testid="sibling-crm-isolated">CRM Operational</div>
        </SectionErrorBoundary>
        <SectionErrorBoundary section="Support">
          <div data-testid="sibling-support-isolated">Support Operational</div>
        </SectionErrorBoundary>
      </div>,
    );

    expect(screen.getByText('ERP Section Temporarily Unavailable')).toBeInTheDocument();
    expect(screen.getByText('Injected ERP fault')).toBeInTheDocument();
    expect(screen.getByTestId('sibling-crm-isolated')).toHaveTextContent('CRM Operational');
    expect(screen.getByTestId('sibling-support-isolated')).toHaveTextContent('Support Operational');
    isolated.unmount();
    consoleErrorSpy.mockRestore();
  });
});
