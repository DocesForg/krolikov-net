const errorResponse = {
  description: "Ошибка запроса или внешнего сервиса",
  content: {
    "application/json": {
      schema: {
        type: "object",
        properties: { error: { type: "string", example: "Описание ошибки" } },
      },
    },
  },
};

const jsonBody = (schema) => ({
  required: true,
  content: { "application/json": { schema } },
});

const objectSchema = (properties, required = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
});

const trackSchema = objectSchema({
  artist: { type: "string", example: "Radiohead" },
  title: { type: "string", example: "No Surprises" },
  album: { type: "string", nullable: true },
  lyrics: { type: "string" },
  source: { type: "string", example: "web" },
});

const openapiSpec = {
  openapi: "3.0.3",
  info: {
    title: "Krolikov.net API",
    version: "0.2.0",
    description: "HTTP API приложения для распознавания музыки, поиска текстов песен и музыкальной аналитики.",
  },
  servers: [{ url: "/", description: "Текущий сервер приложения" }],
  tags: [
    { name: "Распознавание", description: "Распознавание музыки по аудиофайлу и записи микрофона" },
    { name: "Тексты и рекомендации", description: "Поиск текстов, похожих треков и рекомендации по жанру" },
    { name: "Музыка", description: "Анализ треков, обложки и аудиопревью" },
    { name: "Аналитика", description: "История поиска и ML-сопоставление текстов" },
  ],
  paths: {
    "/api/recognize/file": {
      post: {
        tags: ["Распознавание"],
        summary: "Распознать аудиофайл через Chromaprint и AcoustID",
        description: "Принимает аудиофайл размером до 20 MB. Для работы требуется ACOUSTID_CLIENT_KEY.",
        requestBody: {
          required: true,
          content: { "multipart/form-data": { schema: objectSchema({ file: { type: "string", format: "binary" } }, ["file"]) } },
        },
        responses: {
          "200": { description: "Результат распознавания", content: { "application/json": { schema: objectSchema({ track: { type: "object", nullable: true }, score: { type: "number", nullable: true }, candidates: { type: "integer" } }) } } },
          "400": errorResponse, "500": errorResponse, "502": errorResponse,
        },
      },
    },
    "/api/yandex/recognize": {
      post: {
        tags: ["Распознавание"],
        summary: "Распознать аудио через Yandex AI Studio Agent",
        description: "Принимает аудиофайл или запись микрофона, конвертирует её в MP3 и передаёт агенту. Максимальный размер — 20 MB.",
        requestBody: {
          required: true,
          content: { "multipart/form-data": { schema: objectSchema({ file: { type: "string", format: "binary" } }, ["file"]) } },
        },
        responses: { "200": { description: "Результат распознавания" }, "400": errorResponse, "502": errorResponse },
      },
    },
    "/api/lyrics/search": {
      get: {
        tags: ["Тексты и рекомендации"],
        summary: "Найти песню или текст через LRCLIB",
        parameters: [{ name: "q", in: "query", required: true, description: "Название, исполнитель или фрагмент текста песни", schema: { type: "string", example: "Radiohead No Surprises" } }],
        responses: { "200": { description: "Результаты поиска и, для длинных запросов, результат определения песни агентом" }, "400": errorResponse, "502": errorResponse },
      },
    },
    "/api/lyrics/genre": {
      post: {
        tags: ["Тексты и рекомендации"],
        summary: "Подобрать песни по жанру",
        requestBody: jsonBody(objectSchema({ genre: { type: "string", example: "dream pop" } }, ["genre"])),
        responses: { "200": { description: "Рекомендации и найденные в LRCLIB треки" }, "400": errorResponse, "502": errorResponse },
      },
    },
    "/api/lyrics/similar": {
      post: {
        tags: ["Тексты и рекомендации"],
        summary: "Найти похожие треки",
        requestBody: jsonBody(objectSchema({ artist: { type: "string", example: "Radiohead" }, title: { type: "string", example: "No Surprises" } }, ["title"])),
        responses: { "200": { description: "Список похожих треков и результаты LRCLIB" }, "400": errorResponse, "502": errorResponse },
      },
    },
    "/api/yandex/generative": {
      post: {
        tags: ["Тексты и рекомендации"],
        summary: "Отправить запрос Yandex AI Agent",
        requestBody: jsonBody(objectSchema({ query: { type: "string", example: "Подбери малоизвестные группы в жанре shoegaze" } }, ["query"])),
        responses: { "200": { description: "Ответ агента" }, "400": errorResponse, "500": errorResponse, "502": errorResponse },
      },
    },
    "/api/gemini/analyze": {
      post: {
        tags: ["Музыка"],
        summary: "Проанализировать трек через Gemini",
        requestBody: jsonBody(objectSchema({ track: trackSchema })),
        responses: { "200": { description: "AI-анализ трека" }, "502": errorResponse },
      },
    },
    "/api/music/previews": {
      post: {
        tags: ["Музыка"],
        summary: "Получить аудиопревью треков",
        description: "Обрабатывает не более 8 элементов за запрос.",
        requestBody: jsonBody(objectSchema({ items: { type: "array", maxItems: 8, items: objectSchema({ artist: { type: "string" }, title: { type: "string" }, track: { type: "string" } }) } }, ["items"])),
        responses: { "200": { description: "Список доступных превью" }, "502": errorResponse },
      },
    },
    "/api/lyrics/artwork": {
      post: {
        tags: ["Музыка"],
        summary: "Найти обложки треков",
        description: "Обрабатывает не более 8 элементов за запрос.",
        requestBody: jsonBody(objectSchema({ items: { type: "array", maxItems: 8, items: objectSchema({ artist: { type: "string" }, title: { type: "string" }, track: { type: "string" }, album: { type: "string" }, artworkUrl: { type: "string" } }) } }, ["items"])),
        responses: { "200": { description: "Список обложек с исходными индексами элементов" }, "502": errorResponse },
      },
    },
    "/api/analytics/events": {
      post: {
        tags: ["Аналитика"],
        summary: "Сохранить событие поиска",
        requestBody: jsonBody(objectSchema({ query: { type: "string" }, eventType: { type: "string", default: "search" }, artist: { type: "string", nullable: true }, title: { type: "string", nullable: true } }, ["query"])),
        responses: { "201": { description: "Событие сохранено" }, "400": errorResponse, "503": errorResponse },
      },
    },
    "/api/analytics/history": {
      get: {
        tags: ["Аналитика"],
        summary: "Получить историю поиска",
        description: "Возвращает до 30 последних событий.",
        responses: { "200": { description: "История поисковых событий" }, "503": errorResponse },
      },
    },
    "/api/analytics/tracks": {
      post: {
        tags: ["Аналитика"],
        summary: "Сохранить трек и его текст в каталог",
        requestBody: jsonBody(objectSchema({ artist: { type: "string" }, title: { type: "string" }, album: { type: "string", nullable: true }, lyrics: { type: "string", maxLength: 50000 }, source: { type: "string", default: "web" } }, ["artist", "title"])),
        responses: { "201": { description: "Трек сохранён" }, "400": errorResponse, "503": errorResponse },
      },
    },
    "/api/ml/similar": {
      post: {
        tags: ["Аналитика"],
        summary: "Найти похожие тексты песен",
        requestBody: jsonBody(objectSchema({ query: { type: "string", minLength: 3 }, limit: { type: "integer", default: 5, minimum: 1 } }, ["query"])),
        responses: { "200": { description: "Ранжированные похожие тексты" }, "400": errorResponse, "503": errorResponse },
      },
    },
  },
};

export default openapiSpec;
