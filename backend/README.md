# Бэкенд Web-ларька

Сервер интернет-магазина «Web-ларёк» на Express, TypeScript и MongoDB: публичные каталог и заказ, авторизация по JWT, загрузка изображений и управление товарами. Нужны Node.js 26.9.0, npm и MongoDB. Сервер запускается только на Linux с доступным `/proc` (см. раздел «Ограничения»).

## Запуск из чистого дерева

MongoDB должна слушать адрес из `DB_ADDRESS` (по умолчанию `mongodb://127.0.0.1:27017/weblarek`). Локальный экземпляр без пароля поднимается из корня репозитория:

```bash
docker compose -f docker-compose.mongo.yml up -d
```

Файл запускает `mongo:7`, публикует порт `27017` на всех интерфейсах и хранит данные в именованном томе `weblarek-mongo-data`: это подходит только для локальной разработки. Имя тома зафиксировано в файле, поэтому все копии репозитория на машине работают с одним томом.

Затем из корня репозитория:

```bash
cd backend
npm ci
node -e '
  const fs = require("node:fs");
  const { randomBytes } = require("node:crypto");
  const example = fs.readFileSync(".env.example", "utf8");
  const secret = (match, name) => `${name}=${randomBytes(32).toString("hex")}`;
  fs.writeFileSync(".env", example.replace(/^(JWT_(?:ACCESS|REFRESH)_SECRET)=.*$/gm, secret), { mode: 0o600 });
'
npm run start
```

- `npm ci` ставит зависимости по `package-lock.json`.
- Команда с `node -e` создаёт `.env` из `.env.example` и заменяет заглушки секретов случайными значениями. Git игнорирует `.env`, поэтому в чистом дереве его нет. Повторный запуск заменяет секреты: выданные раньше токены перестают действовать.
- `npm run start` запускает сервер через `ts-node` без сборки. Он отвечает на `http://localhost:3000`.

Сервер открывает порт только после подключения к MongoDB, построения индексов и проверки временного и публичного каталогов. Если база недоступна, он печатает `Failed to initialize MongoDB or temporary directory` и завершается с кодом 1, так и не начав слушать.

| Команда | Что делает |
|---|---|
| `npm run dev` | Запускает сервер через `ts-node-dev` и перезапускает его при изменении файлов в `src/`. Если запуск не удался, остаётся ждать следующего изменения |
| `npm run lint` | Проверяет TypeScript-файлы ESLint |
| `npm run typecheck` | Проверяет типы без сборки |
| `npm run build` | Собирает `dist/` и заново копирует туда `src/public` |
| `node dist/app.js` | Запускает собранный сервер после `npm run build`, тоже из `backend/` |

Все команды выполняются из `backend/`. Сервер читает `.env` из рабочего каталога и рядом создаёт файлы времени выполнения: журналы `request.log` и `error.log`, временный каталог `temp/` и каталог загруженных изображений `public/`. Git их игнорирует.

Автотесты сервера запускаются из `backend/` после сборки, по одному файлу: `node tests/access.cjs` и далее `app-upload.cjs`, `cleanup.cjs`, `delete.cjs`, `products.cjs`, `upload.cjs`. Им нужны Docker с локальным образом `mongo:7`.

## Настройки

Сервер читает `.env` из рабочего каталога, а переменные окружения имеют приоритет над файлом. Значение по умолчанию применяется, когда переменная не задана нигде.

| Переменная | По умолчанию | Значение |
|---|---|---|
| `PORT` | `3000` | Порт HTTP-сервера |
| `DB_ADDRESS` | `mongodb://127.0.0.1:27017/weblarek` | Адрес MongoDB. Имя переменной менять нельзя |
| `ORIGIN_ALLOW` | `http://localhost:5173` | Адрес клиента, которому CORS разрешает запросы с cookies. Один origin |
| `JWT_ACCESS_SECRET` | нет | Секрет подписи access-токенов. Обязателен и не может быть пустым |
| `JWT_REFRESH_SECRET` | нет | Секрет подписи refresh-токенов. Обязателен и должен отличаться от `JWT_ACCESS_SECRET` |
| `AUTH_ACCESS_TOKEN_EXPIRY` | `10m` | Срок действия access-токена |
| `AUTH_REFRESH_TOKEN_EXPIRY` | `7d` | Срок действия refresh-токена и cookie `refreshToken` |
| `UPLOAD_PATH_TEMP` | `temp` | Каталог временного хранения загрузок. Не должен совпадать с рабочим каталогом, лежать внутри публичного каталога или содержать его |
| `UPLOAD_PATH` | `images` | Подкаталог `public/` для изображений товаров: относительный путь из латинских букв, цифр, `_` и `-` |
| `UPLOAD_SIZE_LIMIT` | `5MB` | Максимальный размер загружаемого файла: положительное число с суффиксом `B`, `KB` или `MB`, не более `100MB` |
| `UPLOAD_CLEANUP_SCHEDULE` | `0 * * * *` | Расписание очистки временного каталога: выражение cron из 5 или 6 полей. По умолчанию — в начале каждого часа |
| `UPLOAD_CLEANUP_MAX_AGE` | `1d` | Возраст, после которого временный файл считается устаревшим |

Единицы измерения:

- Размер в `UPLOAD_SIZE_LIMIT`: `B` — байты, `KB` — 1024 байта, `MB` — 1024 KB. `5MB` — это 5 242 880 байт: файл такого размера принят, файл на байт больше — нет.
- Сроки `AUTH_ACCESS_TOKEN_EXPIRY`, `AUTH_REFRESH_TOKEN_EXPIRY` и `UPLOAD_CLEANUP_MAX_AGE`: целое положительное число с суффиксом `s`, `m`, `h` или `d` (секунды, минуты, часы, сутки). Значения по умолчанию для токенов — 10 минут и 7 дней — заданы заданием.
- Относительные пути `UPLOAD_PATH_TEMP` и `public/` отсчитываются от рабочего каталога.

При отсутствии или совпадении секретов, неверном формате срока, лимита, расписания или пути сервер печатает причину и завершается с кодом 1 до подключения к базе. Значения секретов в `.env.example` — заглушки: для запуска годятся любые два различных значения, но тот, кто их знает, может подписать токен за любого пользователя.

## Тестовая база

Проверки, автотесты и скрипты наполнения создают записи, поэтому для них нужна отдельная пустая база. Задайте её адрес до запуска сервера: переменная окружения перекрывает значение из `.env`.

```bash
DB_ADDRESS=mongodb://127.0.0.1:27017/weblarek_test npm run start
```

База и индексы создаются при запуске сервера, рабочая база при этом не затрагивается.

## Ограничения

- **Linux.** Запись загрузок и очистка привязаны к временному каталогу через открытый дескриптор и `/proc/self/fd`. На других платформах инициализация завершается ошибкой.
- **Один процесс.** Имена файлов, которые в данный момент записываются или переносятся, хранятся в памяти процесса. На одну базу и один временный каталог должен приходиться один процесс сервера: второй экземпляр с теми же `DB_ADDRESS` и `UPLOAD_PATH_TEMP` не знает о чужих незавершённых операциях.
- **Потеря каталога.** Если закреплённый временный каталог исчез, например удалён при обслуживании диска, новые загрузки отклоняются с ошибкой 500 до перезапуска сервера. Файлы не попадают в воссозданный каталог, который очистка не видит.
- **Cookie и CORS.** Refresh-cookie отправляется с `secure: false` и `sameSite: 'lax'`, как задано уроком: она работает по обычному HTTP на localhost. CORS разрешает единственный origin из `ORIGIN_ALLOW`.
- **Тип файла.** Тип загрузки берётся из заголовка части запроса, содержимое файла не проверяется.

## Маршруты и доступ

Все пути отсчитываются от корня API. Ответ при ошибке — `{ message }` с кодом из таблицы ниже, без внутренних данных.

| Доступ | Метод и путь | Успешный результат |
|---|---|---|
| Публичный | `GET /product` | `200`, `{ items, total }` со всеми товарами и их количеством |
| Публичный | `POST /order` | `200`, `{ id, total }` с новым UUID и суммой из базы |
| Публичный | `POST /auth/register` | `201`, пользователь создан, выдана пара токенов |
| Публичный | `POST /auth/login` | `200`, пароль проверен, выдана пара токенов |
| Refresh cookie | `GET /auth/token` | `200`, текущая сессия обновлена, выдана новая пара |
| Refresh cookie | `GET /auth/logout` | `200`, текущая сессия удалена, cookie истекла, `{ success: true }` |
| Access JWT | `GET /auth/user` | `200`, `{ user, success: true }` |
| Access JWT | `POST /upload` | `201`, `{ fileName, originalName }` |
| Access JWT | `POST /product` | `201`, созданный товар с `_id` |
| Access JWT | `PATCH /product/:productId` | `200`, обновлённый товар с `_id` |
| Access JWT | `DELETE /product/:productId` | `200`, удалённый товар с `_id` |

| Статус | Когда возвращается |
|---|---|
| `400` | Невалидные данные, файл или `productId`, некорректный `_id` при выходе, нарушение условий заказа |
| `401` | Неверные учётные данные; отсутствующий, некорректный, просроченный или отозванный токен |
| `404` | Неизвестный путь, отсутствующий товар при PATCH и DELETE, отсутствующий пользователь при получении профиля, обновлении и выходе |
| `409` | `E11000` по `email` при регистрации или по `title` при создании и изменении товара |
| `500` | Непредвиденный отказ адаптера или сервера |

Доступ к пяти маршрутам Access JWT проверяется до разбора тела, параметров и файла: запрос без действительного access-токена получает `401`, даже если остальные его данные неверны. Каталог, статические изображения и заказ доступны без входа.

## Авторизация: cookie и Bearer

Регистрация принимает `{ email, password, name? }`, вход — `{ email, password }`. Почта уникальна, пароль — от 6 до 72 байт в UTF-8, необязательное имя длиной 2–30 символов по умолчанию равно `Ё-мое`. Регистрация отвечает `201`, вход — `200`; оба возвращают `{ user: { email, name }, success: true, accessToken }` и устанавливают cookie `refreshToken` с атрибутами `Max-Age=604800; Path=/; HttpOnly; SameSite=Lax`.

- **Access-токен** живёт `AUTH_ACCESS_TOKEN_EXPIRY` и приходит только в теле ответа. Защищённые маршруты принимают его в заголовке `Authorization: Bearer <токен>`.
- **Refresh-токен** живёт `AUTH_REFRESH_TOKEN_EXPIRY` и приходит только в httpOnly cookie. Каждая регистрация и каждый вход создают отдельную сессию.

`GET /auth/token` заменяет refresh-токен текущей сессии новым и выдаёт новую пару; прежняя cookie сразу даёт `401`. `GET /auth/logout` удаляет только текущую сессию и отправляет истёкшую cookie. Остальные сессии пользователя продолжают работать.

Ниже регистрация, вход, профиль, обновление и выход. Команды выводят только коды ответов; cookie сохраняются во временном каталоге и удаляются вместе с ним в конце:

```bash
API=http://localhost:3000
EMAIL=admin@example.com
PASSWORD='change-this-password'
JAR=$(mktemp -d)

curl -s -c "$JAR/current" -o /dev/null -w 'register: %{http_code}\n' -H 'Content-Type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\",\"name\":\"Админ\"}" "$API/auth/register"
TOKEN=$(curl -s -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}" "$API/auth/login" | node -pe 'JSON.parse(require("node:fs").readFileSync(0)).accessToken')
curl -s -o /dev/null -w 'profile: %{http_code}\n' -H "Authorization: Bearer $TOKEN" "$API/auth/user"
cp "$JAR/current" "$JAR/previous"
curl -s -b "$JAR/current" -c "$JAR/current" -o /dev/null -w 'refresh: %{http_code}\n' "$API/auth/token"
curl -s -b "$JAR/previous" -o /dev/null -w 'previous cookie: %{http_code}\n' "$API/auth/token"
curl -s -i -b "$JAR/current" "$API/auth/logout"
rm -r "$JAR"
```

Ожидаемый вывод: `register: 201`, `profile: 200`, `refresh: 200`, `previous cookie: 401`, затем заголовки и тело ответа выхода: cookie `refreshToken=; Expires=Thu, 01 Jan 1970 00:00:00 GMT` и `{"success":true}`.

## Загрузка изображения и товар

1. `POST /upload` принимает `multipart/form-data` с одним файлом в поле `file`. Разрешены `image/png`, `image/jpg`, `image/jpeg`, `image/gif` и `image/svg+xml`, размер — до `UPLOAD_SIZE_LIMIT`. Ответ `201` содержит будущий публичный путь и исходное имя, например `{"fileName":"/images/83b2f6f0-1f46-4c3a-9a3c-2d6f1f0c9e11.png","originalName":"5_Dots.png"}`. Файл сохраняется во временном каталоге под именем, которое генерирует сервер: исходное имя в пути не используется. До привязки к товару путь отдаёт `404`, сам временный каталог наружу не отдаётся.
2. `POST /product` принимает JSON с полями `title` (2–30 символов, уникальное), `category`, `description` (необязательное) и `price` (неотрицательное число или `null`, по умолчанию `null`), а в поле `image` — объект из ответа `POST /upload`. Сервер переносит файл из временного каталога в `public/<UPLOAD_PATH>` и только потом записывает товар. Ответ `201` содержит товар с `_id`, изображение доступно по `image.fileName`. Одна загрузка расходуется на одну попытку: повторно передать тот же `image` или готовый путь к статике, например `/images/5_Dots.png`, нельзя — будет `400`. Если запись не удалась, например название занято, файл нужно загрузить заново.
3. `PATCH /product/:productId` обновляет только переданные поля. С новым `image` товар начинает показывать новый файл, а прежний остаётся на диске: его может показывать другой товар. Без `image` изображение сохраняется.
4. `DELETE /product/:productId` удаляет товар и связанный с ним загруженный файл. Файлы остальных товаров и исходные изображения каталога остаются на месте.

Исходные изображения лежат в `src/public/images` и отдаются как статика; при сборке они копируются в `dist/public`. Загруженные изображения хранятся отдельно, в `public/<UPLOAD_PATH>` рабочего каталога, поэтому пересборка их не удаляет.

## Очистка временных файлов

Очистка удаляет из `UPLOAD_PATH_TEMP` только устаревшие файлы: те, что не создавались и не изменялись в течение `UPLOAD_CLEANUP_MAX_AGE`. Она запускается по расписанию `UPLOAD_CLEANUP_SCHEDULE` и не выходит за пределы временного каталога. Свежие файлы и файлы, которые ещё записываются или переносятся, сохраняются; исчезновение файла во время переноса не мешает работе. Файлы за пределами каталога и изображения товаров очистка не трогает.

Загрузка, не привязанная к товару, исчезает при первом запуске очистки после того, как устареет: со значениями по умолчанию — через 24–25 часов. Чтобы увидеть очистку на практике, запустите сервер с частым расписанием и коротким сроком, затем загрузите файл и не создавайте товар:

```bash
UPLOAD_CLEANUP_SCHEDULE='*/5 * * * * *' UPLOAD_CLEANUP_MAX_AGE=10s npm run start
```

Файл исчезнет из `temp/` не позднее чем через 20 секунд после загрузки.

## Наполнение каталога

Готового дампа в репозитории нет, а `POST /product` требует авторизации. Скрипт ниже входит администратором или регистрирует его, затем для каждого товара загружает изображение из `src/public/images` через `POST /upload` и создаёт товар через `POST /product`. Почта и пароль администратора задаются переменными окружения, чтобы не попасть в историю оболочки. Скрипт запускается из `backend/` при работающем сервере; адрес сервера задаёт `SEED_API`, по умолчанию `http://localhost:3000`:

```bash
SEED_EMAIL=admin@example.com SEED_PASSWORD='change-this-password' node - <<'EOF'
// Регистрирует администратора или входит им, затем для каждого товара загружает
// изображение из src/public/images через POST /upload и создаёт товар через POST /product.
const fs = require('node:fs');
const api = process.env.SEED_API || 'http://localhost:3000';
const { SEED_EMAIL: email, SEED_PASSWORD: password } = process.env;

// Файл в src/public/images, название, категория, описание и цена; null — товар нельзя заказать
const goods = [
  ['5_Dots.png', 'Пять точек', 'софт-скил', 'Пять точек, которые не дадут забыть о главном.', 300],
  ['Asterisk_2.png', 'Мамка-таймер', 'софт-скил', 'Будет стоять над душой и не давать прокрастинировать.', null],
  ['Butterfly.png', 'Бабочка', 'другое', 'Лёгкая картинка для тяжёлого дня.', 500],
  ['Leaf.png', 'Лист', 'другое', 'Зелёный лист на память о прогулке.', 250],
  ['Mithosis.png', 'Бэкенд-антистресс', 'другое', 'Сжимайте мячик, чтобы снизить стресс от тем по бэкенду.', 1000],
  ['Pill.png', 'Пилюля', 'кнопка', 'Принимать по одной после каждого код-ревью.', 400],
  ['Polygon.png', 'Полигон', 'хард-скил', 'Многоугольник для испытания интерфейсов.', 750],
  ['Shell.png', 'Ракушка', 'софт-скил', 'Приложите к уху и услышите прод.', 350],
  ['Soft_Flower.png', 'Мягкий цветок', 'дополнительное', 'Мягкий цветок, который не завянет.', 200],
  ['mute-cat.png', 'Немой кот', 'кнопка', 'Молчит даже на код-ревью.', 600],
];

const request = async (method, route, { token, data, form } = {}) => {
  const response = await fetch(`${api}${route}`, {
    method,
    headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(data && { 'Content-Type': 'application/json' }) },
    body: form || (data && JSON.stringify(data)),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};

const main = async () => {
  if (!email || !password) throw new Error('Задайте SEED_EMAIL и SEED_PASSWORD: почту и пароль администратора');
  const credentials = { email, password };
  let session = await request('POST', '/auth/login', { data: credentials });
  if (session.status === 401) {
    session = await request('POST', '/auth/register', { data: { ...credentials, name: 'Админ' } });
  }
  if (session.status === 409) throw new Error('Пользователь с такой почтой уже зарегистрирован с другим паролем');
  // Вход отвечает 200, регистрация — 201.
  if (session.status !== 200 && session.status !== 201) throw new Error(`Не удалось войти или зарегистрировать администратора: ${session.status}`);
  const token = session.body.accessToken;
  const present = new Set((await request('GET', '/product')).body.items.map((item) => item.title));
  for (const [file, title, category, description, price] of goods) {
    if (present.has(title)) {
      console.log(`уже есть: ${title}`);
      continue;
    }
    const form = new FormData();
    form.append('file', new Blob([fs.readFileSync(`src/public/images/${file}`)], { type: 'image/png' }), file);
    const image = await request('POST', '/upload', { token, form });
    const product = image.status === 201 && await request('POST', '/product', {
      token, data: { title, category, description, price, image: image.body },
    });
    if (!product || product.status !== 201) {
      throw new Error(`«${title}»: загрузка ${image.status}${product ? `, создание ${product.status}` : ''}`);
    }
    console.log(`создан: ${title}`);
  }
};

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
EOF
```

Повторный запуск пропускает товары, которые уже есть в каталоге. Проверить результат:

```bash
curl -s http://localhost:3000/product | node -pe 'JSON.parse(require("node:fs").readFileSync(0)).total'
curl -sI http://localhost:3000/images/5_Dots.png
```

Первая команда выводит число товаров, вторая — `200` и тип изображения для статического файла.

## Клиент

В отдельном терминале:

```bash
cd frontend
npm ci
VITE_API_ORIGIN=http://localhost:3000 npm run dev
```

Откройте адрес Vite, по умолчанию `http://localhost:5173`; этот origin разрешён CORS по умолчанию. Каталог, корзина и заказ работают без входа. Ссылка входа в шапке ведёт на `/login`, регистрация — на `/register`; после входа открывается админка по адресу `/admin`.

Остановить MongoDB и освободить порт `27017`, сохранив данные, можно из корня репозитория:

```bash
docker compose -f docker-compose.mongo.yml down
```

Контейнеры и сеть удаляются, а именованный том `weblarek-mongo-data` остаётся: следующий `up -d` подключит тот же том с теми же базами. Удалить том — например, командой `down -v` для этого файла или `docker volume rm weblarek-mongo-data` — значит безвозвратно потерять все его базы вместе с рабочей и тестовыми.
