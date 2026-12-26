# Бэкенд Web-ларька

Для запуска нужны Node.js 26.9.0, npm и MongoDB. Из корня репозитория:

```bash
cd backend
npm ci
cp .env.example .env
npm run start
```

Сервер подключается к MongoDB до начала приёма запросов. Настройки `PORT`, `DB_ADDRESS` и `ORIGIN_ALLOW` задаются в `.env`; переменные окружения имеют приоритет. Для разработки используйте `npm run dev`, для проверки — `npm run lint`, `npm run typecheck` и `npm run build`. После сборки сервер можно запустить командой `node dist/app.js`.

Требование платформы: периодическая очистка временного каталога (`UPLOAD_CLEANUP_SCHEDULE`, `UPLOAD_CLEANUP_MAX_AGE`) привязывает операции к каталогу через открытый дескриптор и `/proc/self/fd`, поэтому сервер запускается только на Linux с доступным `/proc`. На других платформах инициализация завершается с ошибкой. Запись загрузок и очистка используют один закреплённый каталог: после потери привязки (например, каталог удалён при обслуживании диска) новые загрузки безопасно отклоняются до перезапуска сервера.

Для изолированной проверки заранее задайте уникальную пустую базу, не рабочую:

```bash
export DB_ADDRESS=mongodb://127.0.0.1:27017/weblarek_test_example
npm run start
```

Изображения уже находятся в `src/public/images` и копируются в `dist/public/images` при сборке. Чтобы наполнить пустой каталог данными из `.dump/product.json`, при работающем сервере выполните из корня репозитория:

```bash
node -e 'const products = require("./.dump/product.json"); (async () => { for (const product of products) { const response = await fetch("http://localhost:3000/product", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(product) }); if (!response.ok) throw new Error(await response.text()); } })().catch(error => { console.error(error); process.exitCode = 1; });'
```

Повторная загрузка в ту же базу вызовет конфликт уникальных названий. Проверить каталог и изображение можно командами:

```bash
curl http://localhost:3000/product
curl -I http://localhost:3000/images/5_Dots.png
```

`POST /product` принимает JSON товара с `title`, `category`, `image.fileName`, `image.originalName` и необязательными `description`, `price`. `POST /order` принимает `payment` (`card` или `online`), `email`, `phone`, `address`, `total` и непустой массив идентификаторов товаров `items`; сумма проверяется по ценам в базе. Оба маршрута доступны без токена.

Для клиента в отдельном терминале выполните `cd frontend`, `npm ci` и `VITE_API_ORIGIN=http://localhost:3000 npm run dev`; откройте адрес Vite. При настройках по умолчанию CORS разрешает `http://localhost:5173`.
