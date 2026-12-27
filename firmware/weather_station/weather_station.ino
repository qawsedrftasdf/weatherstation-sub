// ESP32 IoT Weather Station firmware
// v0.3.1 — a missing sensor no longer stops the station; UV is averaged.
// v0.3.0 — phone setup via a protected local AP.
//
// Sensor reading and serial output behave as in v0.1:
//   BME280 (I2C 0x77), BH1750 (I2C 0x23), GUVA-S12SD on GPIO34, rain sensor on GPIO35.
// Network features turn on only when a secrets.h file exists next to this sketch.
// Without secrets.h the sketch runs in offline mode (serial output only).
// See secrets.example.h.

#include <Wire.h>
#include <Adafruit_Sensor.h>
#include <Adafruit_BME280.h>
#include <BH1750.h>
#include <WiFi.h>
#include <HTTPClient.h>
#include <NetworkClient.h>
#include <NetworkClientSecure.h>
#include <math.h>
#include <string.h>

#if __has_include("secrets.h")
#include "secrets.h"
#define HAS_SECRETS 1
#else
#define HAS_SECRETS 0
#endif

#ifndef DEVICE_ID
#define DEVICE_ID "demo-01"
#endif

const char *FW_VERSION = "0.3.1";

// Sensor objects
Adafruit_BME280 bme;
BH1750 lightMeter;
bool bmeOk = false;
bool lightOk = false;

const uint8_t BME_ADDR = 0x77;
const uint8_t LIGHT_ADDR = 0x23;
const int UV_SAMPLES = 32;


// ESP32 pin configuration
const int SDA_PIN = 21;
const int SCL_PIN = 22;
const int UV_PIN = 34;    // ADC1
const int RAIN_PIN = 35;  // ADC1 (ADC1 keeps working while Wi-Fi is on; ADC2 does not)

// Timing
const unsigned long SENSOR_INTERVAL_MS = 2000;      // unchanged from v0.1
const unsigned long UPLOAD_INTERVAL_MS = 60000;     // one row per minute
const unsigned long WIFI_RETRY_INTERVAL_MS = 30000; // manual retry if auto-reconnect stalls
const uint16_t HTTP_TIMEOUT_MS = 8000;

struct Reading {
  float temperature;  // C
  float humidity;     // %
  float pressure;     // hPa
  float lux;          // lux (BH1750 returns a negative value on error)
  int uvRaw;          // ADC raw, 12-bit
  int uvMv;           // calibrated mV (separate ADC read)
  int rainRaw;        // ADC raw, 12-bit; dry was ~4095, lower = wetter (not calibrated)
};

// Network state
bool wifiEnabled = false;
wl_status_t lastWifiStatus = WL_NO_SHIELD;
unsigned long lastWifiAttemptMs = 0;
unsigned long lastUploadMs = 0;
bool uploadedOnce = false;

// True when a device answers at this I2C address.
static bool i2cPresent(uint8_t addr) {
  Wire.beginTransmission(addr);
  return Wire.endTransmission() == 0;
}

// Marks unplugged sensors and re-initializes ones that come back.
void checkSensors() {
  if (!i2cPresent(BME_ADDR)) {
    if (bmeOk) Serial.println("WARN: BME280 lost");
    bmeOk = false;
  } else if (!bmeOk) {
    bmeOk = bme.begin(BME_ADDR);
    if (bmeOk) Serial.println("BME280 ready");
  }
  if (!i2cPresent(LIGHT_ADDR)) {
    if (lightOk) Serial.println("WARN: BH1750 lost");
    lightOk = false;
  } else if (!lightOk) {
    lightOk = lightMeter.begin(BH1750::CONTINUOUS_HIGH_RES_MODE, LIGHT_ADDR);
    if (lightOk) {
      Serial.println("BH1750 ready");
      delay(180);  // first high-resolution measurement time
    }
  }
}

// ---------- Sensors (same reads as v0.1) ----------

Reading readSensors() {
  Reading r;
  checkSensors();
  // Missing sensors are sent as null, never as made-up values.
  r.temperature = bmeOk ? bme.readTemperature() : NAN;
  r.humidity = bmeOk ? bme.readHumidity() : NAN;
  r.pressure = bmeOk ? bme.readPressure() / 100.0F : NAN;
  r.lux = lightOk ? lightMeter.readLightLevel() : -1.0f;

  // UV sensing is experimental; these are two separate ADC reads.
  // Note: on the original ESP32 the ADC cannot resolve inputs below roughly
  // 100-150 mV (Espressif docs). A raw reading of 0 is therefore converted by the
  // factory calibration line to a non-zero mV value, so "raw 0 + ~142 mV" most
  // likely means "input below the ADC floor", not a measured 142 mV. Unverified:
  // confirm with a multimeter on the S pin and an outdoor sunlight test.
  long rawSum = 0, mvSum = 0;
  for (int i = 0; i < UV_SAMPLES; i++) {
    rawSum += analogRead(UV_PIN);
    mvSum += analogReadMilliVolts(UV_PIN);
    delay(2);
  }
  r.uvRaw = rawSum / UV_SAMPLES;
  r.uvMv = mvSum / UV_SAMPLES;

  // Resistive rain sensor on GPIO35 (ADC1). Calibration is still pending.
  // A dry plate was observed around 4095; wetting made the reading decrease.
  r.rainRaw = analogRead(RAIN_PIN);
  return r;
}

void printReading(const Reading &r) {
  Serial.println("===== WEATHER STATION =====");

  Serial.print("Temperature: ");
  Serial.print(r.temperature, 2);
  Serial.println(" C");

  Serial.print("Humidity: ");
  Serial.print(r.humidity, 2);
  Serial.println(" %");

  Serial.print("Pressure: ");
  Serial.print(r.pressure, 2);
  Serial.println(" hPa");

  Serial.print("Light: ");
  Serial.print(r.lux, 2);
  Serial.println(" lux");

  Serial.print("UV Raw: ");
  Serial.println(r.uvRaw);

  Serial.print("UV Voltage: ");
  Serial.print(r.uvMv);
  Serial.println(" mV");

  Serial.print("Rain Raw: ");
  Serial.println(r.rainRaw);

  if (wifiEnabled) {
    Serial.print("Wi-Fi: ");
    if (WiFi.status() == WL_CONNECTED) {
      Serial.print("connected, RSSI ");
      Serial.print(WiFi.RSSI());
      Serial.println(" dBm");
    } else {
      Serial.println("not connected");
    }
  }

  Serial.println("------------------------------");
}

// ---------- JSON payload ----------

// Writes a number, or null when the value is NaN/inf or flagged invalid.
static void formatFloat(char *out, size_t n, float v, int decimals, bool valid) {
  if (!valid || isnan(v) || isinf(v)) {
    snprintf(out, n, "null");
  } else {
    snprintf(out, n, "%.*f", decimals, (double)v);
  }
}

// Returns the payload length, or 0 if the buffer was too small.
size_t buildPayload(char *buf, size_t len, const Reading &r, int rssi, unsigned long uptimeS) {
  char t[16], h[16], p[16], l[16];
  formatFloat(t, sizeof(t), r.temperature, 2, true);
  formatFloat(h, sizeof(h), r.humidity, 2, true);
  formatFloat(p, sizeof(p), r.pressure, 2, true);
  formatFloat(l, sizeof(l), r.lux, 2, r.lux >= 0.0f);

  int n = snprintf(buf, len,
                   "{\"device_id\":\"%s\",\"fw\":\"%s\",\"uptime_s\":%lu,\"rssi_dbm\":%d,"
                   "\"temperature_c\":%s,\"humidity_pct\":%s,\"pressure_hpa\":%s,\"lux\":%s,"
                   "\"uv_raw\":%d,\"uv_mv\":%d,\"rain_raw\":%d}",
                   DEVICE_ID, FW_VERSION, uptimeS, rssi,
                   t, h, p, l,
                   r.uvRaw, r.uvMv, r.rainRaw);
  if (n < 0 || (size_t)n >= len) return 0;
  return (size_t)n;
}

// ---------- Wi-Fi ----------

#if HAS_SECRETS
static const char *wifiStatusName(wl_status_t s) {
  switch (s) {
    case WL_CONNECTED: return "connected";
    case WL_NO_SSID_AVAIL: return "SSID not found (2.4 GHz only)";
    case WL_CONNECT_FAILED: return "connect failed (check password)";
    case WL_CONNECTION_LOST: return "connection lost";
    case WL_DISCONNECTED: return "disconnected";
    case WL_IDLE_STATUS: return "idle";
    default: return "other";
  }
}
#endif

#if HAS_SECRETS
#include "WifiSetup.hpp"
#endif

void setupWifi() {
#if HAS_SECRETS
  stationWifi::start();
#else
  Serial.println("Wi-Fi: secrets.h not found -> offline mode (serial only)");
#endif
}

void maintainWifi(unsigned long now) {
#if HAS_SECRETS
  stationWifi::tick(now);
#else
  (void)now;
#endif
}
// ---------- Upload ----------

void maybeUpload(unsigned long now, const Reading &r) {
#if HAS_SECRETS
  if (!wifiEnabled || stationWifi::testing() || strlen(INGEST_URL) == 0) return;
  if (WiFi.status() != WL_CONNECTED) return;
  if (uploadedOnce && now - lastUploadMs < UPLOAD_INTERVAL_MS) return;

  // Mark the slot before sending so a failing server is retried next interval,
  // not every 2 s.
  lastUploadMs = now;
  uploadedOnce = true;

  char payload[384];
  size_t len = buildPayload(payload, sizeof(payload), r, WiFi.RSSI(), now / 1000UL);
  if (len == 0) {
    Serial.println("Upload: payload too large, skipped");
    return;
  }

  bool https = strncmp(INGEST_URL, "https://", 8) == 0;
  NetworkClientSecure secureClient;
  NetworkClient plainClient;
  HTTPClient http;
  http.setConnectTimeout(HTTP_TIMEOUT_MS);
  http.setTimeout(HTTP_TIMEOUT_MS);

  bool ok;
  if (https) {
    secureClient.useBuiltinCACertBundle();  // verify the server with the core's root CA bundle
    ok = http.begin(secureClient, INGEST_URL);
  } else {
    ok = http.begin(plainClient, INGEST_URL);
  }
  if (!ok) {
    Serial.println("Upload: invalid INGEST_URL");
    return;
  }

  http.addHeader("Content-Type", "application/json");
  if (strlen(DEVICE_TOKEN) > 0) {
    http.addHeader("Authorization", String("Bearer ") + DEVICE_TOKEN);
  }

  Serial.print("Upload: ");
  Serial.println(payload);
  int code = http.POST((uint8_t *)payload, len);
  Serial.print("Upload result: HTTP ");
  Serial.print(code);
  if (code < 0) {
    Serial.print(" (");
    Serial.print(HTTPClient::errorToString(code));
    Serial.print(")");
  }
  Serial.println();
  http.end();
#else
  (void)now;
  (void)r;
#endif
}

// ---------- Arduino entry points ----------

void setup() {
  Serial.begin(115200);
  delay(1000);

  Wire.begin(SDA_PIN, SCL_PIN);

  checkSensors();
  if (!bmeOk) Serial.println("WARN: BME280 not found, continuing");
  if (!lightOk) Serial.println("WARN: BH1750 not found, continuing");

  analogReadResolution(12);
  Serial.println("Sensor check done.");
  Serial.print("Firmware: ");
  Serial.println(FW_VERSION);
  setupWifi();
  Serial.println("------------------------------");
}

void loop() {
  unsigned long now = millis();
  maintainWifi(now);

  Reading r = readSensors();
  printReading(r);
  maybeUpload(now, r);

  // Keep serving the phone during the normal interval between readings.
  const unsigned long waitStart = millis();
  while (millis() - waitStart < SENSOR_INTERVAL_MS) {
    maintainWifi(millis());
    delay(10);
  }
}
