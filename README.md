# ESP32 무선 기상 관측기

ESP32에 연결한 센서의 측정값을 Wi-Fi로 전송하고 웹에서 시간대별로 확인하는 동아리 개인 프로젝트입니다. 외부 기상 자료와 센서값을 함께 읽어 AI가 날씨를 설명합니다.

공개용 사본에서는 관측 지역을 예시 지역인 **수원**으로 바꾸고 기기 이름을 `demo-01`로 통일했습니다. 실제 관측소나 운영 서비스에 연결되지 않습니다.

## 소스 살펴보기

| 파일 | 역할 |
| --- | --- |
| [ESP32 펌웨어](firmware/weather_station/weather_station.ino) | 온습도, 기압, 조도, 자외선 신호와 빗물 감지판의 값을 읽어 전송 |
| [데이터 수신 함수](supabase/functions/ingest/index.ts) | 기기 토큰과 측정값을 확인한 뒤 데이터베이스에 저장 |
| [대시보드](dashboard/index.html) | 최근 측정값과 기록, 기상 자료, AI 브리핑 표시 |
| [기상 자료 수집](dashboard/api/sources.js) | 기상청과 MET Norway 등의 예보 자료 조회 |
| [브리핑 생성](dashboard/api/analyze.js) | 관측값과 외부 자료를 정리하고 AI 모델 호출 |
| [Python 실험 코드](python_mvp/) | 기상 자료 분석과 브리핑을 별도로 시험하는 초기 구현 |

## 인터넷 연결 없이 측정하기

1. Arduino IDE에서 ESP32 보드 지원 패키지와 Adafruit BME280, Adafruit Unified Sensor, Adafruit BusIO, BH1750 라이브러리를 설치합니다.
2. BME280(0x77)과 BH1750(0x23)은 SDA 21, SCL 22를 공유합니다. GUVA-S12SD는 GPIO 34, 빗물 감지판의 아날로그 출력은 GPIO 35에 연결합니다.
3. `firmware/weather_station/weather_station.ino`를 열어 `secrets.h` 없이 업로드합니다. 시리얼 모니터를 115200 baud로 설정하면 측정값을 볼 수 있습니다.

자외선 센서의 전압은 자외선지수가 아닙니다. 입력을 접지했을 때도 142 mV가 표시됐으므로 낮은 값은 측정 한계로 구분합니다. 빗물 감지판은 젖음 여부를 파악하는 용도이며 강수량을 측정하지 않습니다.

## 웹 기능을 연결하려면

개인 Supabase 프로젝트와 웹 배포 환경이 필요합니다. [SQL 파일](supabase/migrations/)은 개발 과정의 기록입니다. 설치 순서는 [데이터베이스 테스트](tests/database.test.mjs)를 참고하세요. 예약 작업을 설정하기 전에 주소와 호출 주기를 확인합니다.

- 저장소에서 `project.example.invalid`, `dashboard.example.invalid`, `YOUR_PUBLISHABLE_KEY`를 찾아 본인의 서버 주소와 공개용 키로 교체합니다.
- [설정 예시](firmware/weather_station/secrets.example.h)를 같은 폴더의 `secrets.h`로 복사해 Wi-Fi 정보, 수신 주소, 기기 전용 토큰을 입력합니다. 이 파일은 Git에서 제외됩니다.
- 웹 서버에는 `KMA_SERVICE_KEY`, `GEMINI_API_KEY`, `NVIDIA_API_KEY`를 환경 변수로 설정합니다. API 사용 권한과 모델 지원 여부는 서비스에 따라 다릅니다.
- 실제 지역을 바꿀 때는 위경도, 기상청 격자, 지역 코드, 특보 필터를 함께 수정해야 합니다.

## 테스트

Node.js 24와 Python 3.11 이상에서 다음 명령으로 모의 기상 자료와 메모리 데이터베이스를 이용한 테스트를 실행할 수 있습니다.

```sh
cd tests
npm ci
npm test
cd ../python_mvp
python -m unittest discover -s tests
```

## 참고 자료와 개발 도구

기상청 공공데이터, [Open-Meteo](https://open-meteo.com/), [MET Norway](https://api.met.no/)의 기상 자료를 활용합니다. 코드 작성, 오류 분석과 테스트에는 ChatGPT와 Claude의 도움을 받았습니다.
