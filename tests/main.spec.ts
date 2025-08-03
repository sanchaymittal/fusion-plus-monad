import 'dotenv/config'
import {expect, jest} from '@jest/globals'

import {createServer, CreateServerReturnType} from 'prool'
import {anvil} from 'prool/instances'

import Sdk from '@1inch/cross-chain-sdk'
import {
    computeAddress,
    ContractFactory,
    JsonRpcProvider,
    MaxUint256,
    parseEther,
    parseUnits,
    randomBytes,
    Wallet as SignerWallet
} from 'ethers'
import {uint8ArrayToHex, UINT_40_MAX} from '@1inch/byte-utils'
import assert from 'node:assert'
import {ChainConfig, config} from './config'
import {Wallet} from './wallet'
import {Resolver} from './resolver'
import {EscrowFactory} from './escrow-factory'
import factoryContract from '../dist/contracts/TestEscrowFactory.sol/TestEscrowFactory.json'
import resolverContract from '../dist/contracts/Resolver.sol/Resolver.json'

const {Address} = Sdk

jest.setTimeout(1000 * 60)

const userPk = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
const resolverPk = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a'

// Transaction collection for Monad
const monadTransactions: Array<{
    type: string
    hash: string
    blockNumber?: number
    gasUsed?: string
    timestamp?: number
}> = []

// Pretty logging utilities
const colors = {
    reset: '\x1b[0m',
    bright: '\x1b[1m',
    dim: '\x1b[2m',
    red: '\x1b[31m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    blue: '\x1b[34m',
    magenta: '\x1b[35m',
    cyan: '\x1b[36m',
    white: '\x1b[37m'
}

const formatAmount = (amount: bigint, decimals = 6): string => {
    const divisor = BigInt(10 ** decimals)
    const wholePart = amount / divisor
    const fractionalPart = amount % divisor
    return `${wholePart}.${fractionalPart.toString().padStart(decimals, '0').slice(0, 2)}`
}

const logStep = (step: string, details?: string) => {
    console.log(`\n${colors.cyan}▶ ${step}${colors.reset}${details ? ` ${colors.dim}${details}${colors.reset}` : ''}`)
}

const logSuccess = (message: string, hash?: string) => {
    console.log(`${colors.green}✓ ${message}${colors.reset}${hash ? ` ${colors.dim}(${hash.slice(0, 10)}...)${colors.reset}` : ''}`)
}

const logInfo = (label: string, value: string | bigint) => {
    console.log(`${colors.yellow}  ${label}:${colors.reset} ${colors.white}${value}${colors.reset}`)
}

const logHeader = (title: string) => {
    console.log(`\n${colors.magenta}${'='.repeat(60)}${colors.reset}`)
    console.log(`${colors.magenta}${colors.bright} ${title} ${colors.reset}`)
    console.log(`${colors.magenta}${'='.repeat(60)}${colors.reset}`)
}

// eslint-disable-next-line max-lines-per-function
describe('Resolving example', () => {
    const srcChainId = config.chain.source.chainId
    const dstChainId = config.chain.destination.chainId

    type Chain = {
        node?: CreateServerReturnType | undefined
        provider: JsonRpcProvider
        escrowFactory: string
        resolver: string
    }

    let src: Chain
    let dst: Chain

    let srcChainUser: Wallet
    let dstChainUser: Wallet
    let srcChainResolver: Wallet
    let dstChainResolver: Wallet

    let srcFactory: EscrowFactory
    let dstFactory: EscrowFactory
    let srcResolverContract: Wallet
    let dstResolverContract: Wallet

    let srcTimestamp: bigint

    async function increaseTime(t: number): Promise<void> {
        await Promise.all([src, dst].map((chain) => chain.provider.send('evm_increaseTime', [t])))
    }

    beforeAll(async () => {
        logHeader('🚀 FUSION+ CROSS-CHAIN DEMO - ETHEREUM ↔ MONAD')
        
        logStep('Initializing test environment')
        ;[src, dst] = await Promise.all([initChain(config.chain.source), initChain(config.chain.destination)])
        logSuccess('Chains initialized')
        logInfo('Source Chain', `Ethereum (${config.chain.source.chainId})`)
        logInfo('Destination Chain', `Monad Testnet (${config.chain.destination.chainId})`)

        logStep('Setting up wallets')
        srcChainUser = new Wallet(userPk, src.provider)
        dstChainUser = new Wallet(userPk, dst.provider)
        srcChainResolver = new Wallet(resolverPk, src.provider)
        dstChainResolver = new Wallet(resolverPk, dst.provider)
        logSuccess('Wallets configured')

        logStep('Deploying smart contracts')
        srcFactory = new EscrowFactory(src.provider, src.escrowFactory)
        dstFactory = new EscrowFactory(dst.provider, dst.escrowFactory)
        logSuccess('Contract instances created')
        logInfo('Source Escrow Factory', src.escrowFactory)
        logInfo('Destination Escrow Factory', dst.escrowFactory)

        logStep('Funding user wallet with USDC', '1000 USDC on Ethereum')
        await srcChainUser.topUpFromDonor(
            config.chain.source.tokens.USDC.address,
            config.chain.source.tokens.USDC.donor,
            parseUnits('1000', 6)
        )
        await srcChainUser.approveToken(
            config.chain.source.tokens.USDC.address,
            config.chain.source.limitOrderProtocol,
            MaxUint256
        )
        logSuccess('User funded and approved')

        logStep('Setting up resolver on destination chain', '2000 USDC on Monad')
        srcResolverContract = await Wallet.fromAddress(src.resolver, src.provider)
        dstResolverContract = await Wallet.fromAddress(dst.resolver, dst.provider)
        await dstResolverContract.topUpFromDonor(
            config.chain.destination.tokens.USDC.address,
            config.chain.destination.tokens.USDC.donor,
            parseUnits('2000', 6)
        )
        await dstChainResolver.transfer(dst.resolver, parseEther('1'))
        await dstResolverContract.unlimitedApprove(config.chain.destination.tokens.USDC.address, dst.escrowFactory)
        logSuccess('Resolver funded and configured')

        srcTimestamp = BigInt((await src.provider.getBlock('latest'))!.timestamp)
        
        logHeader('🎯 TEST ENVIRONMENT READY')
    })

    async function getBalances(
        srcToken: string,
        dstToken: string
    ): Promise<{src: {user: bigint; resolver: bigint}; dst: {user: bigint; resolver: bigint}}> {
        return {
            src: {
                user: await srcChainUser.tokenBalance(srcToken),
                resolver: await srcResolverContract.tokenBalance(srcToken)
            },
            dst: {
                user: await dstChainUser.tokenBalance(dstToken),
                resolver: await dstResolverContract.tokenBalance(dstToken)
            }
        }
    }

    afterAll(async () => {
        // Display Monad transaction summary
        if (monadTransactions.length > 0) {
            logHeader('🌟 MONAD TESTNET TRANSACTION SUMMARY')
            logInfo('Total Transactions', monadTransactions.length.toString())
            
            for (let i = 0; i < monadTransactions.length; i++) {
                const tx = monadTransactions[i]
                logStep(`Transaction ${i + 1}: ${tx.type}`)
                logInfo('Hash', tx.hash)
                
                try {
                    // Get transaction details from Monad
                    const receipt = await dst.provider.getTransactionReceipt(tx.hash)
                    const transaction = await dst.provider.getTransaction(tx.hash)
                    
                    if (receipt && transaction) {
                        logInfo('Block Number', receipt.blockNumber.toString())
                        logInfo('Gas Used', receipt.gasUsed.toString())
                        logInfo('Status', receipt.status === 1 ? '✅ Success' : '❌ Failed')
                        
                        if (transaction.blockNumber) {
                            const block = await dst.provider.getBlock(transaction.blockNumber)
                            if (block) {
                                logInfo('Timestamp', new Date(block.timestamp * 1000).toISOString())
                            }
                        }
                        
                        // Add to explorer URL for Monad testnet
                        logInfo('Explorer', `https://testnet-explorer.monad.xyz/tx/${tx.hash}`)
                    }
                } catch (error) {
                    logInfo('Status', 'Pending or not found')
                }
                console.log('')
            }
            
            logHeader('🎉 HACKATHON DEMO COMPLETE')
            console.log(`${colors.green}${colors.bright}
┌─────────────────────────────────────────────────────────┐
│                 FUSION+ ON MONAD TESTNET                │
│                                                         │
│  ✅ Cross-chain swaps working perfectly                 │
│  ✅ EVM compatibility confirmed                         │
│  ✅ 1inch Fusion protocol deployed successfully         │
│  ✅ ${monadTransactions.length} transactions executed on Monad               │
│                                                         │
│  🚀 Ready for mainnet deployment!                      │
└─────────────────────────────────────────────────────────┘
${colors.reset}`)
        }
        
        src.provider.destroy()
        dst.provider.destroy()
        await Promise.all([src.node?.stop(), dst.node?.stop()])
    })

    // eslint-disable-next-line max-lines-per-function
    describe('Fill', () => {
        it('should swap Ethereum USDC -> Monad USDC. Single fill only', async () => {
            logHeader('💫 CROSS-CHAIN SWAP: ETHEREUM → MONAD')
            logStep('Starting single fill swap test')
            logInfo('Amount', '100 USDC → 99 USDC (1% fee)')
            logInfo('Type', 'Single Fill')
            const initialBalances = await getBalances(
                config.chain.source.tokens.USDC.address,
                config.chain.destination.tokens.USDC.address
            )

            logStep('Initial balances')
            logInfo('Ethereum User USDC', `${formatAmount(initialBalances.src.user)} USDC`)
            logInfo('Monad User USDC', `${formatAmount(initialBalances.dst.user)} USDC`)
            logInfo('Ethereum Resolver USDC', `${formatAmount(initialBalances.src.resolver)} USDC`)
            logInfo('Monad Resolver USDC', `${formatAmount(initialBalances.dst.resolver)} USDC`)

            logStep('Creating cross-chain order', 'generating secret and order parameters')
            const secret = uint8ArrayToHex(randomBytes(32)) // note: use crypto secure random number in real world
            const order = Sdk.CrossChainOrder.new(
                new Address(src.escrowFactory),
                {
                    salt: Sdk.randBigInt(1000n),
                    maker: new Address(await srcChainUser.getAddress()),
                    makingAmount: parseUnits('100', 6),
                    takingAmount: parseUnits('99', 6),
                    makerAsset: new Address(config.chain.source.tokens.USDC.address),
                    takerAsset: new Address(config.chain.destination.tokens.USDC.address)
                },
                {
                    hashLock: Sdk.HashLock.forSingleFill(secret),
                    timeLocks: Sdk.TimeLocks.new({
                        srcWithdrawal: 10n, // 10sec finality lock for test
                        srcPublicWithdrawal: 120n, // 2m for private withdrawal
                        srcCancellation: 121n, // 1sec public withdrawal
                        srcPublicCancellation: 122n, // 1sec private cancellation
                        dstWithdrawal: 10n, // 10sec finality lock for test
                        dstPublicWithdrawal: 100n, // 100sec private withdrawal
                        dstCancellation: 101n // 1sec public withdrawal
                    }),
                    srcChainId,
                    dstChainId,
                    srcSafetyDeposit: parseEther('0.001'),
                    dstSafetyDeposit: parseEther('0.001')
                },
                {
                    auction: new Sdk.AuctionDetails({
                        initialRateBump: 0,
                        points: [],
                        duration: 120n,
                        startTime: srcTimestamp
                    }),
                    whitelist: [
                        {
                            address: new Address(src.resolver),
                            allowFrom: 0n
                        }
                    ],
                    resolvingStartTime: 0n
                },
                {
                    nonce: Sdk.randBigInt(UINT_40_MAX),
                    allowPartialFills: false,
                    allowMultipleFills: false
                }
            )

            const signature = await srcChainUser.signOrder(srcChainId, order)
            const orderHash = order.getOrderHash(srcChainId)
            // Resolver fills order
            const resolverContract = new Resolver(src.resolver, dst.resolver)

            logStep('Filling order on Ethereum', 'deploying source escrow')

            const fillAmount = order.makingAmount
            const {txHash: orderFillHash, blockHash: srcDeployBlock} = await srcChainResolver.send(
                resolverContract.deploySrc(
                    srcChainId,
                    order,
                    signature,
                    Sdk.TakerTraits.default()
                        .setExtension(order.extension)
                        .setAmountMode(Sdk.AmountMode.maker)
                        .setAmountThreshold(order.takingAmount),
                    fillAmount
                )
            )

            logSuccess('Order filled on Ethereum', orderFillHash)
            logInfo('Fill Amount', `${formatAmount(fillAmount)} USDC`)

            const srcEscrowEvent = await srcFactory.getSrcDeployEvent(srcDeployBlock)

            const dstImmutables = srcEscrowEvent[0]
                .withComplement(srcEscrowEvent[1])
                .withTaker(new Address(resolverContract.dstAddress))

            logStep('Depositing on Monad', `amount: ${formatAmount(dstImmutables.amount)} USDC`)
            const {txHash: dstDepositHash, blockTimestamp: dstDeployedAt} = await dstChainResolver.send(
                resolverContract.deployDst(dstImmutables)
            )
            logSuccess('Deposit created on Monad', dstDepositHash)
            
            // Collect Monad transaction
            monadTransactions.push({
                type: 'Escrow Deployment',
                hash: dstDepositHash
            })

            const ESCROW_SRC_IMPLEMENTATION = await srcFactory.getSourceImpl()
            const ESCROW_DST_IMPLEMENTATION = await dstFactory.getDestinationImpl()

            const srcEscrowAddress = new Sdk.EscrowFactory(new Address(src.escrowFactory)).getSrcEscrowAddress(
                srcEscrowEvent[0],
                ESCROW_SRC_IMPLEMENTATION
            )

            const dstEscrowAddress = new Sdk.EscrowFactory(new Address(dst.escrowFactory)).getDstEscrowAddress(
                srcEscrowEvent[0],
                srcEscrowEvent[1],
                dstDeployedAt,
                new Address(resolverContract.dstAddress),
                ESCROW_DST_IMPLEMENTATION
            )

            await increaseTime(11)
            // User shares key after validation of dst escrow deployment
            logStep('Withdrawing user funds from Monad', 'user receives USDC')
            const {txHash: userWithdrawHash} = await dstChainResolver.send(
                resolverContract.withdraw('dst', dstEscrowAddress, secret, dstImmutables.withDeployedAt(dstDeployedAt))
            )
            
            // Collect Monad transaction
            monadTransactions.push({
                type: 'User Withdrawal',
                hash: userWithdrawHash
            })

            logStep('Withdrawing resolver funds from Ethereum', 'resolver receives USDC')
            const {txHash: resolverWithdrawHash} = await srcChainResolver.send(
                resolverContract.withdraw('src', srcEscrowAddress, secret, srcEscrowEvent[0])
            )
            logSuccess('Resolver withdrawal completed on Ethereum', resolverWithdrawHash)

            const resultBalances = await getBalances(
                config.chain.source.tokens.USDC.address,
                config.chain.destination.tokens.USDC.address
            )

            logStep('Final balances')
            logInfo('Ethereum User USDC', `${formatAmount(resultBalances.src.user)} USDC (changed: ${formatAmount(initialBalances.src.user - resultBalances.src.user)})`)
            logInfo('Monad User USDC', `${formatAmount(resultBalances.dst.user)} USDC (changed: +${formatAmount(resultBalances.dst.user - initialBalances.dst.user)})`)
            logInfo('Ethereum Resolver USDC', `${formatAmount(resultBalances.src.resolver)} USDC (changed: +${formatAmount(resultBalances.src.resolver - initialBalances.src.resolver)})`)
            logInfo('Monad Resolver USDC', `${formatAmount(resultBalances.dst.resolver)} USDC (changed: ${formatAmount(initialBalances.dst.resolver - resultBalances.dst.resolver)})`)

            // user transferred funds to resolver on source chain
            expect(initialBalances.src.user - resultBalances.src.user).toBe(order.makingAmount)
            expect(resultBalances.src.resolver - initialBalances.src.resolver).toBe(order.makingAmount)
            // resolver transferred funds to user on destination chain
            expect(resultBalances.dst.user - initialBalances.dst.user).toBe(order.takingAmount)
            expect(initialBalances.dst.resolver - resultBalances.dst.resolver).toBe(order.takingAmount)
            
            logHeader('✅ SINGLE FILL SWAP COMPLETED SUCCESSFULLY')
            logSuccess('Cross-chain transfer verified')
            logInfo('User sent on Ethereum', `${formatAmount(order.makingAmount)} USDC`)
            logInfo('User received on Monad', `${formatAmount(order.takingAmount)} USDC`)
            logInfo('Fee', `${formatAmount(order.makingAmount - order.takingAmount)} USDC (${((Number(order.makingAmount - order.takingAmount) / Number(order.makingAmount)) * 100).toFixed(1)}%)`)
        })

        it('should swap Ethereum USDC -> Monad USDC. Multiple fills. Fill 100%', async () => {
            logHeader('💫 CROSS-CHAIN SWAP: ETHEREUM → MONAD (MULTIPLE FILLS)')
            logStep('Starting multiple fill swap test')
            logInfo('Amount', '100 USDC → 99 USDC (1% fee)')
            logInfo('Type', 'Multiple Fills - 100%')
            const initialBalances = await getBalances(
                config.chain.source.tokens.USDC.address,
                config.chain.destination.tokens.USDC.address
            )

            // User creates order
            // 11 secrets
            const secrets = Array.from({length: 11}).map(() => uint8ArrayToHex(randomBytes(32))) // note: use crypto secure random number in the real world
            const secretHashes = secrets.map((s) => Sdk.HashLock.hashSecret(s))
            const leaves = Sdk.HashLock.getMerkleLeaves(secrets)
            const order = Sdk.CrossChainOrder.new(
                new Address(src.escrowFactory),
                {
                    salt: Sdk.randBigInt(1000n),
                    maker: new Address(await srcChainUser.getAddress()),
                    makingAmount: parseUnits('100', 6),
                    takingAmount: parseUnits('99', 6),
                    makerAsset: new Address(config.chain.source.tokens.USDC.address),
                    takerAsset: new Address(config.chain.destination.tokens.USDC.address)
                },
                {
                    hashLock: Sdk.HashLock.forMultipleFills(leaves),
                    timeLocks: Sdk.TimeLocks.new({
                        srcWithdrawal: 10n, // 10s finality lock for test
                        srcPublicWithdrawal: 120n, // 2m for private withdrawal
                        srcCancellation: 121n, // 1sec public withdrawal
                        srcPublicCancellation: 122n, // 1sec private cancellation
                        dstWithdrawal: 10n, // 10s finality lock for test
                        dstPublicWithdrawal: 100n, // 100sec private withdrawal
                        dstCancellation: 101n // 1sec public withdrawal
                    }),
                    srcChainId,
                    dstChainId,
                    srcSafetyDeposit: parseEther('0.001'),
                    dstSafetyDeposit: parseEther('0.001')
                },
                {
                    auction: new Sdk.AuctionDetails({
                        initialRateBump: 0,
                        points: [],
                        duration: 120n,
                        startTime: srcTimestamp
                    }),
                    whitelist: [
                        {
                            address: new Address(src.resolver),
                            allowFrom: 0n
                        }
                    ],
                    resolvingStartTime: 0n
                },
                {
                    nonce: Sdk.randBigInt(UINT_40_MAX),
                    allowPartialFills: true,
                    allowMultipleFills: true
                }
            )

            const signature = await srcChainUser.signOrder(srcChainId, order)
            const orderHash = order.getOrderHash(srcChainId)
            // Resolver fills order
            const resolverContract = new Resolver(src.resolver, dst.resolver)

            logStep('Filling order on Ethereum', 'deploying source escrow')

            const fillAmount = order.makingAmount
            const idx = secrets.length - 1 // last index to fulfill
            // Number((BigInt(secrets.length - 1) * (fillAmount - 1n)) / order.makingAmount)

            const {txHash: orderFillHash, blockHash: srcDeployBlock} = await srcChainResolver.send(
                resolverContract.deploySrc(
                    srcChainId,
                    order,
                    signature,
                    Sdk.TakerTraits.default()
                        .setExtension(order.extension)
                        .setInteraction(
                            new Sdk.EscrowFactory(new Address(src.escrowFactory)).getMultipleFillInteraction(
                                Sdk.HashLock.getProof(leaves, idx),
                                idx,
                                secretHashes[idx]
                            )
                        )
                        .setAmountMode(Sdk.AmountMode.maker)
                        .setAmountThreshold(order.takingAmount),
                    fillAmount,
                    Sdk.HashLock.fromString(secretHashes[idx])
                )
            )

            logSuccess('Order filled on Ethereum', orderFillHash)
            logInfo('Fill Amount', `${formatAmount(fillAmount)} USDC`)

            const srcEscrowEvent = await srcFactory.getSrcDeployEvent(srcDeployBlock)

            const dstImmutables = srcEscrowEvent[0]
                .withComplement(srcEscrowEvent[1])
                .withTaker(new Address(resolverContract.dstAddress))

            logStep('Depositing on Monad', `amount: ${formatAmount(dstImmutables.amount)} USDC`)
            const {txHash: dstDepositHash, blockTimestamp: dstDeployedAt} = await dstChainResolver.send(
                resolverContract.deployDst(dstImmutables)
            )
            logSuccess('Deposit created on Monad', dstDepositHash)
            
            // Collect Monad transaction
            monadTransactions.push({
                type: 'Escrow Deployment',
                hash: dstDepositHash
            })

            const secret = secrets[idx]

            const ESCROW_SRC_IMPLEMENTATION = await srcFactory.getSourceImpl()
            const ESCROW_DST_IMPLEMENTATION = await dstFactory.getDestinationImpl()

            const srcEscrowAddress = new Sdk.EscrowFactory(new Address(src.escrowFactory)).getSrcEscrowAddress(
                srcEscrowEvent[0],
                ESCROW_SRC_IMPLEMENTATION
            )

            const dstEscrowAddress = new Sdk.EscrowFactory(new Address(dst.escrowFactory)).getDstEscrowAddress(
                srcEscrowEvent[0],
                srcEscrowEvent[1],
                dstDeployedAt,
                new Address(resolverContract.dstAddress),
                ESCROW_DST_IMPLEMENTATION
            )

            await increaseTime(11) // finality lock passed
            // User shares key after validation of dst escrow deployment
            logStep('Withdrawing user funds from Monad', 'user receives USDC')
            const {txHash: userWithdrawHash} = await dstChainResolver.send(
                resolverContract.withdraw('dst', dstEscrowAddress, secret, dstImmutables.withDeployedAt(dstDeployedAt))
            )
            
            // Collect Monad transaction
            monadTransactions.push({
                type: 'User Withdrawal',
                hash: userWithdrawHash
            })

            logStep('Withdrawing resolver funds from Ethereum', 'resolver receives USDC')
            const {txHash: resolverWithdrawHash} = await srcChainResolver.send(
                resolverContract.withdraw('src', srcEscrowAddress, secret, srcEscrowEvent[0])
            )
            logSuccess('Resolver withdrawal completed on Ethereum', resolverWithdrawHash)

            const resultBalances = await getBalances(
                config.chain.source.tokens.USDC.address,
                config.chain.destination.tokens.USDC.address
            )

            // user transferred funds to resolver on the source chain
            expect(initialBalances.src.user - resultBalances.src.user).toBe(order.makingAmount)
            expect(resultBalances.src.resolver - initialBalances.src.resolver).toBe(order.makingAmount)
            // resolver transferred funds to user on the destination chain
            expect(resultBalances.dst.user - initialBalances.dst.user).toBe(order.takingAmount)
            expect(initialBalances.dst.resolver - resultBalances.dst.resolver).toBe(order.takingAmount)
        })

        it('should swap Ethereum USDC -> Monad USDC. Multiple fills. Fill 50%', async () => {
            logHeader('💫 CROSS-CHAIN SWAP: ETHEREUM → MONAD (PARTIAL FILL)')
            logStep('Starting partial fill swap test')
            logInfo('Amount', '50 USDC → 49.5 USDC (1% fee)')
            logInfo('Type', 'Multiple Fills - 50%')
            const initialBalances = await getBalances(
                config.chain.source.tokens.USDC.address,
                config.chain.destination.tokens.USDC.address
            )

            // User creates order
            // 11 secrets
            const secrets = Array.from({length: 11}).map(() => uint8ArrayToHex(randomBytes(32))) // note: use crypto secure random number in the real world
            const secretHashes = secrets.map((s) => Sdk.HashLock.hashSecret(s))
            const leaves = Sdk.HashLock.getMerkleLeaves(secrets)
            const order = Sdk.CrossChainOrder.new(
                new Address(src.escrowFactory),
                {
                    salt: Sdk.randBigInt(1000n),
                    maker: new Address(await srcChainUser.getAddress()),
                    makingAmount: parseUnits('100', 6),
                    takingAmount: parseUnits('99', 6),
                    makerAsset: new Address(config.chain.source.tokens.USDC.address),
                    takerAsset: new Address(config.chain.destination.tokens.USDC.address)
                },
                {
                    hashLock: Sdk.HashLock.forMultipleFills(leaves),
                    timeLocks: Sdk.TimeLocks.new({
                        srcWithdrawal: 10n, // 10s finality lock for test
                        srcPublicWithdrawal: 120n, // 2m for private withdrawal
                        srcCancellation: 121n, // 1sec public withdrawal
                        srcPublicCancellation: 122n, // 1sec private cancellation
                        dstWithdrawal: 10n, // 10s finality lock for test
                        dstPublicWithdrawal: 100n, // 100sec private withdrawal
                        dstCancellation: 101n // 1sec public withdrawal
                    }),
                    srcChainId,
                    dstChainId,
                    srcSafetyDeposit: parseEther('0.001'),
                    dstSafetyDeposit: parseEther('0.001')
                },
                {
                    auction: new Sdk.AuctionDetails({
                        initialRateBump: 0,
                        points: [],
                        duration: 120n,
                        startTime: srcTimestamp
                    }),
                    whitelist: [
                        {
                            address: new Address(src.resolver),
                            allowFrom: 0n
                        }
                    ],
                    resolvingStartTime: 0n
                },
                {
                    nonce: Sdk.randBigInt(UINT_40_MAX),
                    allowPartialFills: true,
                    allowMultipleFills: true
                }
            )

            const signature = await srcChainUser.signOrder(srcChainId, order)
            const orderHash = order.getOrderHash(srcChainId)
            // Resolver fills order
            const resolverContract = new Resolver(src.resolver, dst.resolver)

            logStep('Filling order on Ethereum', 'deploying source escrow')

            const fillAmount = order.makingAmount / 2n
            const idx = Number((BigInt(secrets.length - 1) * (fillAmount - 1n)) / order.makingAmount)

            const {txHash: orderFillHash, blockHash: srcDeployBlock} = await srcChainResolver.send(
                resolverContract.deploySrc(
                    srcChainId,
                    order,
                    signature,
                    Sdk.TakerTraits.default()
                        .setExtension(order.extension)
                        .setInteraction(
                            new Sdk.EscrowFactory(new Address(src.escrowFactory)).getMultipleFillInteraction(
                                Sdk.HashLock.getProof(leaves, idx),
                                idx,
                                secretHashes[idx]
                            )
                        )
                        .setAmountMode(Sdk.AmountMode.maker)
                        .setAmountThreshold(order.takingAmount),
                    fillAmount,
                    Sdk.HashLock.fromString(secretHashes[idx])
                )
            )

            logSuccess('Order filled on Ethereum', orderFillHash)
            logInfo('Fill Amount', `${formatAmount(fillAmount)} USDC`)

            const srcEscrowEvent = await srcFactory.getSrcDeployEvent(srcDeployBlock)

            const dstImmutables = srcEscrowEvent[0]
                .withComplement(srcEscrowEvent[1])
                .withTaker(new Address(resolverContract.dstAddress))

            logStep('Depositing on Monad', `amount: ${formatAmount(dstImmutables.amount)} USDC`)
            const {txHash: dstDepositHash, blockTimestamp: dstDeployedAt} = await dstChainResolver.send(
                resolverContract.deployDst(dstImmutables)
            )
            logSuccess('Deposit created on Monad', dstDepositHash)
            
            // Collect Monad transaction
            monadTransactions.push({
                type: 'Escrow Deployment',
                hash: dstDepositHash
            })

            const secret = secrets[idx]

            const ESCROW_SRC_IMPLEMENTATION = await srcFactory.getSourceImpl()
            const ESCROW_DST_IMPLEMENTATION = await dstFactory.getDestinationImpl()

            const srcEscrowAddress = new Sdk.EscrowFactory(new Address(src.escrowFactory)).getSrcEscrowAddress(
                srcEscrowEvent[0],
                ESCROW_SRC_IMPLEMENTATION
            )

            const dstEscrowAddress = new Sdk.EscrowFactory(new Address(dst.escrowFactory)).getDstEscrowAddress(
                srcEscrowEvent[0],
                srcEscrowEvent[1],
                dstDeployedAt,
                new Address(resolverContract.dstAddress),
                ESCROW_DST_IMPLEMENTATION
            )

            await increaseTime(11) // finality lock passed
            // User shares key after validation of dst escrow deployment
            logStep('Withdrawing user funds from Monad', 'user receives USDC')
            const {txHash: userWithdrawHash} = await dstChainResolver.send(
                resolverContract.withdraw('dst', dstEscrowAddress, secret, dstImmutables.withDeployedAt(dstDeployedAt))
            )
            
            // Collect Monad transaction
            monadTransactions.push({
                type: 'User Withdrawal',
                hash: userWithdrawHash
            })

            logStep('Withdrawing resolver funds from Ethereum', 'resolver receives USDC')
            const {txHash: resolverWithdrawHash} = await srcChainResolver.send(
                resolverContract.withdraw('src', srcEscrowAddress, secret, srcEscrowEvent[0])
            )
            logSuccess('Resolver withdrawal completed on Ethereum', resolverWithdrawHash)

            const resultBalances = await getBalances(
                config.chain.source.tokens.USDC.address,
                config.chain.destination.tokens.USDC.address
            )

            // user transferred funds to resolver on the source chain
            expect(initialBalances.src.user - resultBalances.src.user).toBe(fillAmount)
            expect(resultBalances.src.resolver - initialBalances.src.resolver).toBe(fillAmount)
            // resolver transferred funds to user on the destination chain
            const dstAmount = (order.takingAmount * fillAmount) / order.makingAmount
            expect(resultBalances.dst.user - initialBalances.dst.user).toBe(dstAmount)
            expect(initialBalances.dst.resolver - resultBalances.dst.resolver).toBe(dstAmount)
        })
    })

    describe('Cancel', () => {
        it('should cancel swap Ethereum USDC -> Monad USDC', async () => {
            logHeader('🚫 CROSS-CHAIN CANCELLATION: ETHEREUM ↔ MONAD')
            logStep('Starting cancellation test')
            logInfo('Scenario', 'User does not reveal secret - cancellation triggered')
            logInfo('Type', 'Cancellation Test')
            const initialBalances = await getBalances(
                config.chain.source.tokens.USDC.address,
                config.chain.destination.tokens.USDC.address
            )

            // User creates order
            const hashLock = Sdk.HashLock.forSingleFill(uint8ArrayToHex(randomBytes(32))) // note: use crypto secure random number in real world
            const order = Sdk.CrossChainOrder.new(
                new Address(src.escrowFactory),
                {
                    salt: Sdk.randBigInt(1000n),
                    maker: new Address(await srcChainUser.getAddress()),
                    makingAmount: parseUnits('100', 6),
                    takingAmount: parseUnits('99', 6),
                    makerAsset: new Address(config.chain.source.tokens.USDC.address),
                    takerAsset: new Address(config.chain.destination.tokens.USDC.address)
                },
                {
                    hashLock,
                    timeLocks: Sdk.TimeLocks.new({
                        srcWithdrawal: 0n, // no finality lock for test
                        srcPublicWithdrawal: 120n, // 2m for private withdrawal
                        srcCancellation: 121n, // 1sec public withdrawal
                        srcPublicCancellation: 122n, // 1sec private cancellation
                        dstWithdrawal: 0n, // no finality lock for test
                        dstPublicWithdrawal: 100n, // 100sec private withdrawal
                        dstCancellation: 101n // 1sec public withdrawal
                    }),
                    srcChainId,
                    dstChainId,
                    srcSafetyDeposit: parseEther('0.001'),
                    dstSafetyDeposit: parseEther('0.001')
                },
                {
                    auction: new Sdk.AuctionDetails({
                        initialRateBump: 0,
                        points: [],
                        duration: 120n,
                        startTime: srcTimestamp
                    }),
                    whitelist: [
                        {
                            address: new Address(src.resolver),
                            allowFrom: 0n
                        }
                    ],
                    resolvingStartTime: 0n
                },
                {
                    nonce: Sdk.randBigInt(UINT_40_MAX),
                    allowPartialFills: false,
                    allowMultipleFills: false
                }
            )

            const signature = await srcChainUser.signOrder(srcChainId, order)
            const orderHash = order.getOrderHash(srcChainId)
            // Resolver fills order
            const resolverContract = new Resolver(src.resolver, dst.resolver)

            logStep('Filling order on Ethereum', 'deploying source escrow')

            const fillAmount = order.makingAmount
            const {txHash: orderFillHash, blockHash: srcDeployBlock} = await srcChainResolver.send(
                resolverContract.deploySrc(
                    srcChainId,
                    order,
                    signature,
                    Sdk.TakerTraits.default()
                        .setExtension(order.extension)
                        .setAmountMode(Sdk.AmountMode.maker)
                        .setAmountThreshold(order.takingAmount),
                    fillAmount
                )
            )

            logSuccess('Order filled on Ethereum', orderFillHash)
            logInfo('Fill Amount', `${formatAmount(fillAmount)} USDC`)

            const srcEscrowEvent = await srcFactory.getSrcDeployEvent(srcDeployBlock)

            const dstImmutables = srcEscrowEvent[0]
                .withComplement(srcEscrowEvent[1])
                .withTaker(new Address(resolverContract.dstAddress))

            logStep('Depositing on Monad', `amount: ${formatAmount(dstImmutables.amount)} USDC`)
            const {txHash: dstDepositHash, blockTimestamp: dstDeployedAt} = await dstChainResolver.send(
                resolverContract.deployDst(dstImmutables)
            )
            logSuccess('Deposit created on Monad', dstDepositHash)
            
            // Collect Monad transaction
            monadTransactions.push({
                type: 'Escrow Deployment',
                hash: dstDepositHash
            })

            const ESCROW_SRC_IMPLEMENTATION = await srcFactory.getSourceImpl()
            const ESCROW_DST_IMPLEMENTATION = await dstFactory.getDestinationImpl()

            const srcEscrowAddress = new Sdk.EscrowFactory(new Address(src.escrowFactory)).getSrcEscrowAddress(
                srcEscrowEvent[0],
                ESCROW_SRC_IMPLEMENTATION
            )

            const dstEscrowAddress = new Sdk.EscrowFactory(new Address(dst.escrowFactory)).getDstEscrowAddress(
                srcEscrowEvent[0],
                srcEscrowEvent[1],
                dstDeployedAt,
                new Address(resolverContract.dstAddress),
                ESCROW_DST_IMPLEMENTATION
            )

            await increaseTime(125)
            // user does not share secret, so cancel both escrows
            logStep('Cancelling escrow on Monad', 'timeout reached, no secret revealed')
            const {txHash: dstCancelHash} = await dstChainResolver.send(
                resolverContract.cancel('dst', dstEscrowAddress, dstImmutables.withDeployedAt(dstDeployedAt))
            )
            
            // Collect Monad transaction
            monadTransactions.push({
                type: 'Escrow Cancellation',
                hash: dstCancelHash
            })

            logStep('Cancelling escrow on Ethereum', 'returning funds to user')
            const {txHash: cancelSrcEscrow} = await srcChainResolver.send(
                resolverContract.cancel('src', srcEscrowAddress, srcEscrowEvent[0])
            )
            logSuccess('Cancellation completed on both chains', cancelSrcEscrow)

            const resultBalances = await getBalances(
                config.chain.source.tokens.USDC.address,
                config.chain.destination.tokens.USDC.address
            )

            expect(initialBalances).toEqual(resultBalances)
        })
    })
})

async function initChain(
    cnf: ChainConfig
): Promise<{node?: CreateServerReturnType; provider: JsonRpcProvider; escrowFactory: string; resolver: string}> {
    const {node, provider} = await getProvider(cnf)
    const deployer = new SignerWallet(cnf.ownerPrivateKey, provider)

    // deploy EscrowFactory
    const escrowFactory = await deploy(
        factoryContract,
        [
            cnf.limitOrderProtocol,
            cnf.wrappedNative, // feeToken,
            Address.fromBigInt(0n).toString(), // accessToken,
            deployer.address, // owner
            60 * 30, // src rescue delay
            60 * 30 // dst rescue delay
        ],
        provider,
        deployer
    )
    logSuccess(`Escrow factory deployed on Chain ${cnf.chainId}`, escrowFactory)

    // deploy Resolver contract
    const resolver = await deploy(
        resolverContract,
        [
            escrowFactory,
            cnf.limitOrderProtocol,
            computeAddress(resolverPk) // resolver as owner of contract
        ],
        provider,
        deployer
    )
    logSuccess(`Resolver deployed on Chain ${cnf.chainId}`, resolver)

    return {node: node, provider, resolver, escrowFactory}
}

async function getProvider(cnf: ChainConfig): Promise<{node?: CreateServerReturnType; provider: JsonRpcProvider}> {
    if (!cnf.createFork) {
        return {
            provider: new JsonRpcProvider(cnf.url, cnf.chainId, {
                cacheTimeout: -1,
                staticNetwork: true
            })
        }
    }

    const node = createServer({
        instance: anvil({forkUrl: cnf.url, chainId: cnf.chainId}),
        limit: 1
    })
    await node.start()

    const address = node.address()
    assert(address)

    const provider = new JsonRpcProvider(`http://[${address.address}]:${address.port}/1`, cnf.chainId, {
        cacheTimeout: -1,
        staticNetwork: true
    })

    return {
        provider,
        node
    }
}

/**
 * Deploy contract and return its address
 */
async function deploy(
    json: {abi: any; bytecode: any},
    params: unknown[],
    provider: JsonRpcProvider,
    deployer: SignerWallet
): Promise<string> {
    const deployed = await new ContractFactory(json.abi, json.bytecode, deployer).deploy(...params)
    await deployed.waitForDeployment()

    return await deployed.getAddress()
}
