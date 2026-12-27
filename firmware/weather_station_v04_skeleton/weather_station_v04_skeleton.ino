// ESP32 IoT Weather Station Firmware — v0.4.0 SKELETON (NOT UPLOADED, NOT COMPILE-VERIFIED)
//
// IMPORTANT RULES:
//   - Keep this file separate from firmware/weather_station/ (working v0.3.1).
//   - Do NOT auto-upload to hardware without checking wiring and voltage first.
//   - Do NOT call any LLM API directly from the ESP32.
//   - Keep UPLOAD_INTERVAL_MS at 60000 ms (1 min) unless backend 3-min freshness
//     checks in dashboard/api/analyze.js and dashboard/app.js are updated together.
//   - Arduino IDE auto-generates prototypes: keep functions BELOW `struct Reading`.

#include <Wire.h>
#include <Adafruit_Sensor.h>
#include <Adafruit_BME280.h>
#include <BH1750.h>
#include <math.h>

const char *FW_VERSION = "0.4.0-skeleton";

// ---------- Safety switches ----------
// Keep 0 until multimeter confirms 3.3V logic and external transistor/MOSFET switch!
// NEVER assume an ESP32 GPIO pin can safely power the rain sensor module directly.
#define RAIN_POWER_CONTROL_ENABLED 0
// Set to a real digital-input GPIO (e.g. 26 or 27, avoiding boot-strapping pins) ONLY after wiring DO.
#define RAIN_DO_PIN -1
// Optional BH1750 MTreg adjustment for bright outdoor sunlight saturation (default 69).
// Leave unchanged (69) until real outdoor saturation is observed.
#define BH1750_MTREG_VALUE 69

// ---------- Pin configuration ----------
const int SDA_PIN = 21;
const int SCL_PIN = 22;
const int UV_PIN = 34;          // ADC1 (safe with Wi-Fi)
const int RAIN_AO_PIN = 35;     // ADC1 (safe with Wi-Fi)
#if RAIN_POWER_CONTROL_ENABLED
const int RAIN_PWR_CTRL_PIN = 25;   // Drives NPN/MOSFET gate, NOT module VCC directly!
const unsigned long RAIN_SETTLE_MS = 30;  // Target 10-50 ms; verify with scope/ADC stability test
#endif

// ---------- Sensor addresses & sampling ----------
const uint8_t BME_ADDR = 0x77;
const uint8_t LIGHT_ADDR = 0x23;
const int UV_SAMPLES = 32;
const int RAIN_SAMPLES = 8;

// ---------- Timing ----------
const unsigned long SENSOR_INTERVAL_MS = 2000;
const unsigned long UPLOAD_INTERVAL_MS = 60000;  // Keep 1 min for backend 3-min freshness check

// ---------- Sensor state ----------
Adafruit_BME280 bme;
BH1750 lightMeter;
bool bmeOk = false;
bool lightOk = false;
uint8_t bmeChipId = 0;

// Keep ALL functions that reference Reading BELOW this struct (Arduino auto-prototype quirk).
struct Reading {
  float temperature;   // C (BME280 Forced Mode)
  float humidity;      // % (invalid/0% check recommended if chip is BMP280)
  float pressure;      // hPa
  float lux;           // lux (negative = BH1750 error)
  int uvRaw;           // 12-bit ADC raw average (NOT UV index)
  int uvMv;            // analogReadMilliVolts() average (NOT UV index)
  int rainRaw;         // 12-bit ADC raw average (4095 dry, lower = wetter; NOT mm)
  int rainDo;          // -1 = unused, 0 or 1 = LM393 DO pin
  bool bmeIsBmp280;    // true if chip ID 0x58 detected instead of BME280 (0x60)
};

static bool i2cPresent(uint8_t addr) {
  Wire.beginTransmission(addr);
  return Wire.endTransmission() == 0;
}

static uint8_t readChipId(uint8_t addr, uint8_t reg) {
  Wire.beginTransmission(addr);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return 0;
  if (Wire.requestFrom(addr, (uint8_t)1) != 1) return 0;
  return Wire.read();
}

void initOrRecoverSensors() {
  if (!i2cPresent(BME_ADDR)) {
    if (bmeOk) Serial.println("WARN: BME280 lost");
    bmeOk = false;
  } else if (!bmeOk) {
    bmeChipId = readChipId(BME_ADDR, 0xD0);
    if (bmeChipId == 0x58) {
      Serial.println("WARN: Chip ID 0x58 detected (BMP280, no humidity sensor!)");
    }
    bmeOk = bme.begin(BME_ADDR);
    if (bmeOk) {
      // Forced Mode minimizes self-heating between measurements.
      bme.setSampling(
        Adafruit_BME280::MODE_FORCED,
        Adafruit_BME280::SAMPLING_X1,  // temperature
        Adafruit_BME280::SAMPLING_X1,  // pressure
        Adafruit_BME280::SAMPLING_X1,  // humidity
        Adafruit_BME280::FILTER_OFF
      );
      Serial.print("BME280 Forced Mode ready (chipID=0x");
      Serial.print(bmeChipId, HEX);
      Serial.println(")");
    }
  }

  if (!i2cPresent(LIGHT_ADDR)) {
    if (lightOk) Serial.println("WARN: BH1750 lost");
    lightOk = false;
  } else if (!lightOk) {
    lightOk = lightMeter.begin(BH1750::CONTINUOUS_HIGH_RES_MODE, LIGHT_ADDR);
    if (lightOk) {
      lightMeter.setMTreg(BH1750_MTREG_VALUE);
      delay(180);
      Serial.print("BH1750 ready (MTreg=");
      Serial.print(BH1750_MTREG_VALUE);
      Serial.println(")");
    }
  }
}

void readRainSensor(int &outRaw, int &outDo) {
#if RAIN_POWER_CONTROL_ENABLED
  // Switch transistor ON -> wait for circuit stabilization -> sample -> switch OFF.
  digitalWrite(RAIN_PWR_CTRL_PIN, HIGH);
  delay(RAIN_SETTLE_MS);
#endif

  long sum = 0;
  for (int i = 0; i < RAIN_SAMPLES; i++) {
    sum += analogRead(RAIN_AO_PIN);
    delay(2);
  }
  outRaw = (int)(sum / RAIN_SAMPLES);

#if RAIN_DO_PIN >= 0
  outDo = digitalRead(RAIN_DO_PIN);
#else
  outDo = -1;
#endif

#if RAIN_POWER_CONTROL_ENABLED
  digitalWrite(RAIN_PWR_CTRL_PIN, LOW);
#endif
}

Reading readSensors() {
  Reading r;
  initOrRecoverSensors();

  if (bmeOk) {
    bme.takeForcedMeasurement();  // Required each cycle in MODE_FORCED
    r.temperature = bme.readTemperature();
    r.humidity = bme.readHumidity();
    r.pressure = bme.readPressure() / 100.0F;
    r.bmeIsBmp280 = (bmeChipId == 0x58);
  } else {
    r.temperature = NAN;
    r.humidity = NAN;
    r.pressure = NAN;
    r.bmeIsBmp280 = false;
  }

  r.lux = lightOk ? lightMeter.readLightLevel() : -1.0f;

  // GUVA-S12SD: multi-sample average; raw 0 + ~142mV can reflect ADC low-voltage floor.
  long uvRawSum = 0;
  long uvMvSum = 0;
  for (int i = 0; i < UV_SAMPLES; i++) {
    uvRawSum += analogRead(UV_PIN);
    uvMvSum += analogReadMilliVolts(UV_PIN);
    delay(2);
  }
  r.uvRaw = (int)(uvRawSum / UV_SAMPLES);
  r.uvMv = (int)(uvMvSum / UV_SAMPLES);

  readRainSensor(r.rainRaw, r.rainDo);
  return r;
}

void printReading(const Reading &r) {
  Serial.println("===== WEATHER STATION v0.4 SKELETON =====");
  Serial.print("Temperature: "); Serial.print(r.temperature, 2); Serial.println(" C");
  Serial.print("Humidity: "); Serial.print(r.humidity, 2); Serial.println(" %");
  if (r.bmeIsBmp280) Serial.println("WARN: BMP280 detected (check sensor module)");
  Serial.print("Pressure: "); Serial.print(r.pressure, 2); Serial.println(" hPa");
  Serial.print("Light: "); Serial.print(r.lux, 2); Serial.println(" lux");
  Serial.print("UV Raw: "); Serial.println(r.uvRaw);
  Serial.print("UV Voltage: "); Serial.print(r.uvMv); Serial.println(" mV");
  Serial.print("Rain Raw (AO): "); Serial.println(r.rainRaw);
  Serial.print("Rain DO: "); Serial.println(r.rainDo);
  Serial.print("Rain Power Control: ");
  Serial.println(RAIN_POWER_CONTROL_ENABLED ? "ENABLED" : "DISABLED (safe default)");
  Serial.println("------------------------------");
}

void setup() {
  Serial.begin(115200);
  delay(1000);
  Wire.begin(SDA_PIN, SCL_PIN);
  analogReadResolution(12);

#if RAIN_DO_PIN >= 0
  pinMode(RAIN_DO_PIN, INPUT);
#endif
#if RAIN_POWER_CONTROL_ENABLED
  pinMode(RAIN_PWR_CTRL_PIN, OUTPUT);
  digitalWrite(RAIN_PWR_CTRL_PIN, LOW);
#endif

  initOrRecoverSensors();
  Serial.print("Skeleton FW: ");
  Serial.println(FW_VERSION);
  Serial.println("Note: Wi-Fi/HTTPS upload code from v0.3.1 is intentionally omitted here.");
  Serial.println("Merge into working firmware ONLY after wiring/voltage verification.");
}

void loop() {
  Reading r = readSensors();
  printReading(r);
  delay(SENSOR_INTERVAL_MS);
}
