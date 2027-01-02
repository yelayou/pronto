import type { PaymentMethod } from '@/types'

/** Short payment names for dispatcher messages. */
export const PAYMENT_LABEL: Record<PaymentMethod, string> = {
  cash: 'cash',
  etransfer: 'e-transfer',
  card: 'card',
}
