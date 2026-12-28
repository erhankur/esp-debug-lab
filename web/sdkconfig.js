// Reads the few settings of an ESP-IDF project that say something about failures of OpenOCD.
// The file can hold passwords, so nothing else in it is kept.
'use strict';
function readSdkconfig(text) {
  // The last line of a setting counts, as in ESP-IDF, also if it turns the setting off.
  const value = (name) => [...text.matchAll(new RegExp(`^(?:CONFIG_${name}=(.*?)|# CONFIG_${name} is not set)\\s*$`, 'gm'))].at(-1)?.[1]?.replace(/^"(.*)"$/, '$1');
  const isOn = (name) => value(name) === 'y';
  const target = value('IDF_TARGET');
  if (!/^esp32[a-z0-9]*$/.test(target ?? '')) throw new Error('This is no sdkconfig of ESP-IDF. It does not name a chip in CONFIG_IDF_TARGET.');
  const size = value('ESPTOOLPY_FLASHSIZE');
  const offset = value('PARTITION_TABLE_OFFSET');
  // Who can start and read a hardware trace of the app. An ESP-IDF without it does not name it.
  const trace = !/CONFIG_ESP_RISCV_TRACE_ENABLE\b/.test(text) ? null : !isOn('ESP_RISCV_TRACE_ENABLE') ? 'off'
    : !isOn('ESP_RISCV_TRACE_OPENOCD') ? 'alone' : isOn('ESP_RISCV_TRACE_AUTOSTART') ? 'app' : 'openocd';
  // Security that turns JTAG off for good at the first start, unless the project allows JTAG.
  const secure = [isOn('SECURE_BOOT') && 'secure boot', (isOn('SECURE_FLASH_ENC_ENABLED') || isOn('FLASH_ENCRYPTION_ENABLED')) && 'flash encryption'].filter(Boolean);
  const names = (list) => list.some(isOn) ? 'on' : list.some((name) => text.includes(`CONFIG_${name} `)) ? 'off' : null;
  return {
    trace,
    target,
    secure: secure.length && !isOn('SECURE_BOOT_ALLOW_JTAG') ? `${secure.join(' and ')} without CONFIG_SECURE_BOOT_ALLOW_JTAG` : null,
    cores: { on: 'one core', off: 'all cores' }[names(['FREERTOS_UNICORE', 'ESP_SYSTEM_SINGLE_CORE_MODE'])] ?? null,
    // Only what is on tells something. An app can also go to sleep without these settings.
    sleep: isOn('PM_ENABLE') && isOn('FREERTOS_USE_TICKLESS_IDLE') && !isOn('USJ_NO_AUTO_LS_ON_CONNECTION') ? 'on' : null,
    // The name has changed over the releases of ESP-IDF.
    protection: names(['ESP_SYSTEM_MEMPROT', 'ESP_SYSTEM_MEMPROT_FEATURE', 'ESP32C3_MEMPROT_FEATURE', 'ESP32S2_MEMPROT_FEATURE']),
    flashSize: /^\d+MB$/.test(size ?? '') ? size : null,
    // ESPTOOLPY_FLASHMODE itself says dio for QIO too, since the bootloader is flashed that way.
    flashMode: ['QIO', 'QOUT', 'DIO', 'DOUT', 'OPI'].find((one) => isOn(`ESPTOOLPY_FLASHMODE_${one}`)) ?? null,
    // The app can find out by itself that the flash is octal. Then the setting says nothing.
    octal: isOn('ESPTOOLPY_OCT_FLASH') ? 'on' : isOn('ESPTOOLPY_FLASH_MODE_AUTO_DETECT') ? null : 'off',
    partitionTable: /^(0x[0-9a-f]+|\d+)$/i.test(offset ?? '') ? `0x${Number(offset).toString(16)}` : null,
  };
}
if (typeof module !== 'undefined') module.exports = readSdkconfig;
