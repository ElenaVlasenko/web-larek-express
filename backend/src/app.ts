import express from 'express';
import cors from 'cors';
import config from './config';

const app = express();

app.use(cors({ origin: config.originAllow }));
app.use(express.json());

app.listen(config.port);
