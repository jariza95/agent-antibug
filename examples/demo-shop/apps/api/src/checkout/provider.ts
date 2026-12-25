/** Simulated external card processor. The test cards trigger each failure. */
export interface PaymentProvider {
  charge(amountCents: number, cardNumber: string): Promise<ChargeResult>;
}

export type ChargeResult = { status: "approved"; ref: string } | { status: "declined" } | { status: "timeout" };

export const TEST_CARDS = {
  approved: "4242424242424242",
  declined: "4000000000000002",
  timeout: "4000000000000044",
} as const;

export const fakeProvider: PaymentProvider = {
  async charge(amountCents, cardNumber) {
    if (cardNumber === TEST_CARDS.declined) return { status: "declined" };
    if (cardNumber === TEST_CARDS.timeout) return { status: "timeout" };
    return { status: "approved", ref: `ch_${Date.now().toString(36)}_${amountCents}` };
  },
};
