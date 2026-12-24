import type { ReceiptDto } from "./payments.schema.ts";

export type {
  ReceiptCopyKind,
  ReceiptDeliveryChannel,
  ReceiptDeliveryInput,
  ReceiptDeliveryResultDto,
  ReceiptDiscountLineDto,
  ReceiptDto,
  ReceiptItemGroupDto,
  ReceiptItemLineDto,
  ReceiptPaymentDetailsDto,
  ReceiptRoomChargeLineDto,
  ReceiptSurchargeLineDto,
  ReceiptTotalsDto,
} from "./payments.schema.ts";

/** Email payload handed to `sendMail` after the receipt record already exists. */
export type ReceiptMailMessage = {
  to: string;
  subject: string;
  text: string;
  html?: string;
};

/** Injectable email sender matching `src/modules/notifications/mail.service.ts`. */
export type ReceiptMailer = (message: ReceiptMailMessage) => Promise<void>;

/** Injectable print dispatcher run as a retryable side effect after persistence. */
export type ReceiptPrintDispatcher = (receipt: ReceiptDto) => Promise<void>;

/** Optional side-effect seams for receipt issuance, delivery, and testing. */
export type ReceiptServiceDeps = {
  mailer?: ReceiptMailer;
  printer?: ReceiptPrintDispatcher;
  now?: () => Date;
};
