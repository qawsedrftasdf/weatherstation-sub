// secrets.example.h — template only. Real values never go into git.
//
// 1. Copy this file to secrets.h in the same folder (weather_station/).
//    secrets.h is listed in .gitignore, so it stays on your PC.
// 2. Fill in the values below and upload the sketch again.
//
// Without secrets.h the firmware runs in offline mode (serial output only).

#pragma once

// ESP32-WROOM-32 supports 2.4 GHz Wi-Fi only (WPA/WPA2-Personal).
// 5 GHz networks, WPA2-Enterprise (ID+password school Wi-Fi) and captive-portal
// login pages will not work. A phone hotspot set to 2.4 GHz is the easiest test.
// Blank on first boot: enter the target network on the phone.
#define WIFI_SSID ""
#define WIFI_PASSWORD ""
// Use the local setup tool to create a unique password. Empty disables the AP.
#define SETUP_PASSWORD ""

// Server endpoint that receives readings.
// Leave empty ("") to test the Wi-Fi connection without uploading.
// Supabase ingest function:
//   "https://project.example.invalid/functions/v1/ingest"
#define INGEST_URL ""

// Device token sent as "Authorization: Bearer <token>".
// Reuse the original demo-01 token. Reissuing it invalidates the old one.
// This is NOT a Supabase API key. Never put a Supabase key here.
#define DEVICE_TOKEN ""

// Letters, digits and hyphens only.
#define DEVICE_ID "demo-01"
