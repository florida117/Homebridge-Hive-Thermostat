/**
 * HiveHeatingAccessory — maps a Hive heating zone, or a room of Hive radiator
 * valves, to a HomeKit Thermostat. The two behave identically in Hive; a
 * radiator valve also carries a Battery service, since the valves run on AA
 * cells (see HiveAccessoryBase.trackBattery()).
 *
 * Mode mapping (Hive -> HomeKit TargetHeatingCoolingState):
 *   OFF                  -> OFF
 *   MANUAL               -> HEAT
 *   SCHEDULE             -> AUTO
 *   During a boost the zone shows the mode it will return to (the API layer
 *   reads it from Hive), or HEAT when Hive does not say.
 *
 * Cool is never exposed (Hive cannot cool). Auto is kept so the Hive schedule
 * stays selectable from HomeKit. Note: Apple Home honours validValues and hides
 * Cool, but the Homebridge accessories UI renders a generic thermostat control
 * that always shows all four buttons regardless of validValues.
 *
 * Until the first poll lands, when Hive marks the zone offline, or when Hive
 * itself has stopped answering, reads fail with a communication error so the
 * Home app shows "No Response" rather than stale values.
 */

import { PlatformAccessory, Service, CharacteristicValue } from 'homebridge';
import type { HiveThermostatPlatform } from './platform';
import {
  HiveHeatingType,
  HiveHeatingZone,
  HiveMode,
  applyHeatingMode,
  applyHeatingTarget,
} from './hiveApi';
import { HIVE_MIN_TEMP, HIVE_MAX_TEMP, HIVE_TEMP_STEP, clampTarget } from './settings';
import { HiveAccessoryBase } from './accessoryBase';

/** How long to wait for the other half of a mode/temperature pair. */
const CHANGE_GATHER_MS = 100;

type PendingChange = { mode?: HiveMode; target?: number; write: Promise<void> };

export class HiveHeatingAccessory extends HiveAccessoryBase<HiveHeatingZone> {
  private readonly service: Service;
  private pending?: PendingChange;

  constructor(
    platform: HiveThermostatPlatform,
    private readonly accessory: PlatformAccessory,
    hiveId: string,
    hiveType: HiveHeatingType,
  ) {
    super(platform, () => this.service, platform.Characteristic.CurrentTemperature);
    const { Service, Characteristic } = this.platform;
    const valve = hiveType === 'trvcontrol';

    this.accessory
      .getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Hive')
      .setCharacteristic(Characteristic.Model, valve ? 'Radiator Valve' : 'Heating Zone')
      .setCharacteristic(Characteristic.SerialNumber, hiveId);

    this.service =
      this.accessory.getService(Service.Thermostat) ||
      this.accessory.addService(Service.Thermostat);

    this.service
      .getCharacteristic(Characteristic.TargetHeatingCoolingState)
      .setProps({
        validValues: [
          Characteristic.TargetHeatingCoolingState.OFF,
          Characteristic.TargetHeatingCoolingState.HEAT,
          Characteristic.TargetHeatingCoolingState.AUTO,
        ],
      })
      .onGet(() => this.guard(() => this.targetState()))
      .onSet((v) => this.setTargetState(v));

    this.service
      .getCharacteristic(Characteristic.CurrentHeatingCoolingState)
      .onGet(() => this.guard(() => this.currentState()));

    this.service
      .getCharacteristic(Characteristic.TargetTemperature)
      .setProps({
        minValue: HIVE_MIN_TEMP,
        maxValue: HIVE_MAX_TEMP,
        minStep: HIVE_TEMP_STEP,
      })
      .onGet(() => this.guard(() => clampTarget(this.reading(this.latest!.targetTemperature))))
      .onSet((v) => this.setTargetTemp(v));

    this.service
      .getCharacteristic(Characteristic.CurrentTemperature)
      .onGet(() => this.guard(() => this.reading(this.latest!.currentTemperature)));

    this.service
      .getCharacteristic(Characteristic.TemperatureDisplayUnits)
      .onGet(() => Characteristic.TemperatureDisplayUnits.CELSIUS);

    this.restoreBattery(this.accessory);
  }

  /** Push fresh state into HomeKit. */
  update(zone: HiveHeatingZone): void {
    if (!this.accept(zone)) {
      return;
    }
    const { Characteristic } = this.platform;

    if (zone.currentTemperature === undefined) {
      this.service.updateCharacteristic(
        Characteristic.CurrentTemperature,
        this.communicationFailure(),
      );
    } else {
      this.service.updateCharacteristic(
        Characteristic.CurrentTemperature,
        zone.currentTemperature,
      );
    }
    if (zone.targetTemperature !== undefined) {
      this.service.updateCharacteristic(
        Characteristic.TargetTemperature,
        clampTarget(zone.targetTemperature),
      );
    }
    this.service.updateCharacteristic(
      Characteristic.CurrentHeatingCoolingState,
      this.currentState(),
    );
    this.service.updateCharacteristic(
      Characteristic.TargetHeatingCoolingState,
      this.targetState(),
    );
    this.trackBattery(this.accessory, zone.battery);
  }

  // ---- getters -------------------------------------------------------------

  /** A temperature, or No Response when Hive has never sent one. */
  private reading(temp: number | undefined): number {
    if (temp === undefined) {
      throw this.communicationFailure();
    }
    return temp;
  }

  private currentState(): number {
    const { Characteristic } = this.platform;
    return this.latest!.heating
      ? Characteristic.CurrentHeatingCoolingState.HEAT
      : Characteristic.CurrentHeatingCoolingState.OFF;
  }

  private targetState(): number {
    const { Characteristic } = this.platform;
    switch (this.latest!.mode) {
      case 'OFF':
        return Characteristic.TargetHeatingCoolingState.OFF;
      case 'SCHEDULE':
        return Characteristic.TargetHeatingCoolingState.AUTO;
      default:
        return Characteristic.TargetHeatingCoolingState.HEAT;
    }
  }

  // ---- setters -------------------------------------------------------------

  private async setTargetState(value: CharacteristicValue): Promise<void> {
    const { TargetHeatingCoolingState } = this.platform.Characteristic;
    switch (value) {
      case TargetHeatingCoolingState.OFF:
        return this.gather({ mode: 'OFF' });
      case TargetHeatingCoolingState.AUTO:
        return this.gather({ mode: 'SCHEDULE' });
      default:
        return this.gather({ mode: 'MANUAL' });
    }
  }

  private async setTargetTemp(value: CharacteristicValue): Promise<void> {
    return this.gather({ target: value as number });
  }

  /**
   * Gather a mode or temperature write with its other half, and carry the pair
   * out together; both writes settle with it. What a temperature means depends
   * on the mode, and HomeKit runs a scene's two writes at the same time — so on
   * its own the temperature would act on the mode the zone is leaving.
   */
  private gather(part: { mode?: HiveMode; target?: number }): Promise<void> {
    this.requireState();
    if (!this.pending) {
      const pending = {} as PendingChange;
      pending.write = new Promise((resolve) => setTimeout(resolve, CHANGE_GATHER_MS)).then(() => {
        this.pending = undefined;
        return this.send(pending).finally(() => this.platform.pollSoon());
      });
      this.pending = pending;
    }
    Object.assign(this.pending, part);
    return this.pending.write;
  }

  private async send({ mode, target }: PendingChange): Promise<void> {
    // The setters act on a copy: `latest` only moves once Hive has accepted.
    const zone = { ...this.requireState() };
    // MANUAL needs no write of its own when a temperature comes with it: a
    // temperature off the schedule is sent as MANUAL anyway.
    if (mode !== undefined && !(mode === 'MANUAL' && target !== undefined)) {
      await this.platform.setHeatingMode(zone, mode);
      applyHeatingMode(this.requireState(), mode);
    }
    // A temperature sent to a zone being turned off would turn it back on.
    if (target !== undefined && mode !== 'OFF') {
      if (mode !== undefined) {
        applyHeatingMode(zone, mode);
      }
      await this.platform.setHeatingTarget(zone, target);
      const latest = this.requireState();
      if (mode !== undefined) {
        applyHeatingMode(latest, mode);
      }
      applyHeatingTarget(latest, target);
    }
  }
}
