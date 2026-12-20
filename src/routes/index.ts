import { Router } from 'express';
import { cartsRouter } from './carts';
import { catalogRouter } from './catalog';
import { commentsRouter } from './comments';
import { filesRouter } from './files';
import { meRouter } from './me';
import { mediaRouter } from './media';
import { portraitsRouter } from './portraits';
import { ratingsRouter } from './ratings';
import { shopOrdersRouter } from './shop-orders';
import { socialRouter } from './social';
import { statsRouter } from './stats';
import { ticketOrdersRouter } from './ticket-orders';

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
apiV1Router.use(portraitsRouter);
apiV1Router.use(filesRouter);
apiV1Router.use(socialRouter);
