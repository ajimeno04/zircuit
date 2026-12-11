import { createApi } from '@reduxjs/toolkit/query/react'
import { selectChainById } from '@/store/chainsSlice'
import { Contract } from 'ethers'
import { createWeb3ReadOnly } from '@/hooks/wallets/web3'
import type { RootState } from '.'
import { CHAINALYSIS_OFAC_CONTRACT } from '@/config/constants'
import chains from '@/config/chains'

// Chainalysis contract ABI and address
const contractAbi = [
  {
    inputs: [],
    stateMutability: 'nonpayable',
    type: 'constructor',
  },
  {
    inputs: [
      {
        internalType: 'address',
        name: 'addr',
        type: 'address',
      },
    ],
    name: 'isSanctioned',
    outputs: [
      {
        internalType: 'bool',
        name: '',
        type: 'bool',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
]

const noopBaseQuery = async () => ({ data: null })

const createBadRequestError = (message: string) => ({
  error: { status: 400, statusText: 'Bad Request', data: message },
})

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const SANCTIONS_API_TIMEOUT_MS = 5_000

function getSanctionsApiUrl(): string {
  return (process.env.NEXT_PUBLIC_SANCTIONS_API_URL || '').trim()
}

function getOracleAddress(): string {
  const override = (process.env.NEXT_PUBLIC_SANCTIONS_ORACLE_ADDRESS || '').trim()
  return override && EVM_ADDRESS_RE.test(override) ? override : CHAINALYSIS_OFAC_CONTRACT
}

/**
 * Checks an address against an HTTPS sanctions API (`GET <base>/v1/check/<address>?only=sanctions`).
 * Fails closed (throws) on non-HTTPS URLs, embedded credentials, non-2xx responses,
 * timeouts, incomplete coverage, or unrecognized statuses.
 */
export async function checkSanctionedViaApi(address: string, apiUrl: string): Promise<boolean> {
  let base: URL
  try {
    base = new URL(apiUrl.trim())
  } catch {
    throw new Error('Invalid NEXT_PUBLIC_SANCTIONS_API_URL')
  }
  if (base.protocol !== 'https:' || base.username || base.password) {
    throw new Error('NEXT_PUBLIC_SANCTIONS_API_URL must use https without embedded credentials')
  }
  const basePath = base.pathname.replace(/\/+$/, '')
  const endpoint = new URL(base.origin)
  endpoint.pathname = `${basePath}/v1/check/${encodeURIComponent(address)}`
  endpoint.searchParams.set('only', 'sanctions')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SANCTIONS_API_TIMEOUT_MS)
  try {
    const res = await fetch(endpoint.toString(), {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`Sanctions API HTTP ${res.status}`)
    const data = (await res.json()) as {
      sanctions?: { complete?: unknown; status?: unknown }
    }
    if (data?.sanctions?.complete !== true) {
      throw new Error('Sanctions API returned incomplete coverage')
    }
    const status = data.sanctions.status
    if (status === 'SANCTIONED') return true
    if (status === 'NONE' || status === 'UNSANCTIONED') return false
    throw new Error('Sanctions API returned unrecognized status')
  } finally {
    clearTimeout(timer)
  }
}

// Note: Chainalysis stopped updating its public on-chain sanctions oracle
// (0x40c57923924b5c5c5455c48d93317139addac8fb) in March 2026. Set
// NEXT_PUBLIC_SANCTIONS_API_URL to use an HTTPS sanctions API instead, or
// NEXT_PUBLIC_SANCTIONS_ORACLE_ADDRESS to point at another maintained contract.
export const ofacApi = createApi({
  reducerPath: 'ofacApi',
  baseQuery: noopBaseQuery,
  endpoints: (builder) => ({
    getIsSanctioned: builder.query({
      async queryFn(address, { getState }) {
        if (!address) return createBadRequestError('No address provided')

        const apiUrl = getSanctionsApiUrl()
        if (apiUrl) {
          try {
            const isAddressBlocked = await checkSanctionedViaApi(address, apiUrl)
            return { data: isAddressBlocked }
          } catch (error) {
            return { error: { status: 'CUSTOM_ERROR', data: (error as Error).message } }
          }
        }

        const state = getState()
        const chain = selectChainById(state as RootState, chains.eth)

        if (!chain) return createBadRequestError('Chain info not found')

        const provider = createWeb3ReadOnly(chain)
        const contract = new Contract(getOracleAddress(), contractAbi, provider)

        try {
          const isAddressBlocked: boolean = await contract['isSanctioned'](address)
          return { data: isAddressBlocked }
        } catch (error) {
          return { error: { status: 'CUSTOM_ERROR', data: (error as Error).message } }
        }
      },
      keepUnusedDataFor: 24 * 60 * 60, // 24 hours
    }),
  }),
})

// Export hooks for usage in functional components, which are
// auto-generated based on the defined endpoints
export const { useGetIsSanctionedQuery } = ofacApi
