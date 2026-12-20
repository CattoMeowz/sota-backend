import { social } from './social';
import { Router } from 'express';
import { cartsRouter } from './carts';
import { catalogRouter } from './catalog';
import { commentsRouter } from './comments';
import { meRouter } from './me';
import { mediaRouter } from './media';
import { ratingsRouter } from './ratings';
import { shopOrdersRouter } from './shop-orders';
import { statsRouter } from './stats';
import { ticketOrdersRouter } from './ticket-orders';
import { portraits } from './portraits';
import { files } from './files';

/** Base `/api/v1` router where domain feature routers are mounted. */
export const apiV1Router = Router();

apiV1Router.use(meRouter);
apiV1Router.use(catalogRouter);
apiV1Router.use(ratingsRouter);
apiV1Router.use(commentsRouter);
apiV1Router.use(mediaRouter);
apiV1Router.use(statsRouter);
apiV1Router.use(ticketOrdersRouter);
apiV1Router.use(shopOrdersRouter);
apiV1Router.use(cartsRouter);
apiV1Router.use(portraits);
apiV1Router.use(files);
apiV1Router.use(social);
