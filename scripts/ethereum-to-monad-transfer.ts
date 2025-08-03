#!/usr/bin/env node
import 'dotenv/config'
import Sdk from '@1inch/cross-chain-sdk'
import {
    JsonRpcProvider,
    MaxUint256,
    parseUnits,
    parseEther,
    randomBytes,
    Wallet as PKWallet,
    AbiCoder,
    Contract,
    Signer,
    TransactionRequest,
    Interface,
    Signature,
    id
} from 'ethers'
import {uint8ArrayToHex, UINT_40_MAX} from '@1inch/byte-utils'

const {Address} = Sdk

// Configuration - assumes contracts are already deployed
const CONFIG = {
    source: {
        chainId: 1, // Ethereum mainnet
        url: process.env.SRC_CHAIN_RPC || 'https://eth-mainnet.g.alchemy.com/v2/YOUR_KEY',
        escrowFactory: process.env.SRC_ESCROW_FACTORY || '0x...', // Replace with deployed address
        resolver: process.env.SRC_RESOLVER || '0x...', // Replace with deployed address
        limitOrderProtocol: '0x111111125421ca6dc452d289314280a0f8842a65',
        tokens: {
            USDC: {
                address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
            }
        }
    },
    destination: {
        chainId: 10143, // Monad Testnet Chain ID
        url: 'https://testnet-rpc.monad.xyz',
        escrowFactory: process.env.DST_ESCROW_FACTORY || '0x...', // Replace with deployed address
        resolver: process.env.DST_RESOLVER || '0x...', // Replace with deployed address
        limitOrderProtocol: '0xa31184062Ce11D0dA8551b31142711dDD6123308',
        tokens: {
            USDC: {
                address: '0x5945F679e3BcC04759Dd0cE0548066613E7Dd5b3'
            }
        }
    }
}

// Private keys - replace with your actual keys
const USER_PRIVATE_KEY =
    process.env.USER_PRIVATE_KEY || '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
const RESOLVER_PRIVATE_KEY =
    process.env.RESOLVER_PRIVATE_KEY || '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a'

// ERC20 ABI for token operations
const ERC20_ABI = [
    'function balanceOf(address owner) view returns (uint256)',
    'function transfer(address to, uint256 amount) returns (bool)',
    'function approve(address spender, uint256 amount) returns (bool)',
    'function allowance(address owner, address spender) view returns (uint256)'
]

// Resolver contract ABI (minimal interface needed)
const RESOLVER_ABI = [
    'function deploySrc(tuple(bytes32 orderHash, bytes32 hashLock, address maker, address taker, address token, uint256 amount, uint256 safetyDeposit, uint256 timeLocks) immutables, tuple(uint256 salt, address maker, uint256 makingAmount, uint256 takingAmount, address makerAsset, address takerAsset, uint256 makerTraits, bytes makingAmountData, bytes takingAmountData, bytes getMakingAmountData, bytes getTakingAmountData, bytes predicate, bytes permit, bytes preInteraction, bytes postInteraction) order, bytes32 r, bytes32 vs, uint256 amount, uint256 takerTraits, bytes calldata args) payable',
    'function deployDst(tuple(bytes32 orderHash, bytes32 hashLock, address maker, address taker, address token, uint256 amount, uint256 safetyDeposit, uint256 timeLocks) immutables, uint256 cancellationTimelocksSelector) payable',
    'function withdraw(address escrow, bytes32 secret, tuple(bytes32 orderHash, bytes32 hashLock, address maker, address taker, address token, uint256 amount, uint256 safetyDeposit, uint256 timeLocks) immutables)',
    'function cancel(address escrow, tuple(bytes32 orderHash, bytes32 hashLock, address maker, address taker, address token, uint256 amount, uint256 safetyDeposit, uint256 timeLocks) immutables)'
]

// EscrowFactory contract ABI (minimal interface needed)
const ESCROW_FACTORY_ABI = [
    'function ESCROW_SRC_IMPLEMENTATION() view returns (address)',
    'function ESCROW_DST_IMPLEMENTATION() view returns (address)',
    'event SrcEscrowCreated(tuple(bytes32 orderHash, bytes32 hashLock, address maker, address taker, address token, uint256 amount, uint256 safetyDeposit, uint256 timeLocks) immutables, tuple(address maker, uint256 amount, address token, uint256 safetyDeposit) complement)'
]

// Wallet class for handling transactions and signing
class Wallet {
    public provider: JsonRpcProvider
    public signer: Signer
    private coder = AbiCoder.defaultAbiCoder()

    constructor(privateKeyOrSigner: string | Signer, provider: JsonRpcProvider) {
        this.provider = provider
        this.signer =
            typeof privateKeyOrSigner === 'string'
                ? new PKWallet(privateKeyOrSigner, this.provider)
                : privateKeyOrSigner
    }

    async tokenBalance(token: string): Promise<bigint> {
        const tokenContract = new Contract(token, ERC20_ABI, this.provider)
        return tokenContract.balanceOf(await this.getAddress())
    }

    public async getAddress(): Promise<string> {
        return this.signer.getAddress()
    }

    public async approveToken(token: string, spender: string, amount: bigint): Promise<void> {
        const tx = await this.signer.sendTransaction({
            to: token,
            data: '0x095ea7b3' + this.coder.encode(['address', 'uint256'], [spender, amount]).slice(2)
        })
        await tx.wait()
    }

    public async signOrder(srcChainId: number, order: Sdk.CrossChainOrder): Promise<string> {
        const typedData = order.getTypedData(srcChainId)
        return this.signer.signTypedData(
            typedData.domain,
            {Order: typedData.types[typedData.primaryType]},
            typedData.message
        )
    }

    async send(param: TransactionRequest): Promise<{txHash: string; blockTimestamp: bigint; blockHash: string}> {
        const res = await this.signer.sendTransaction({...param, gasLimit: 10_000_000})
        const receipt = await res.wait(1)

        if (receipt && receipt.status) {
            return {
                txHash: receipt.hash,
                blockTimestamp: BigInt((await res.getBlock())!.timestamp),
                blockHash: res.blockHash as string
            }
        }

        throw new Error('Transaction failed')
    }
}

// Resolver class for interacting with resolver contracts
class Resolver {
    private readonly iface = new Interface(RESOLVER_ABI)

    constructor(
        public readonly srcAddress: string,
        public readonly dstAddress: string
    ) {}

    public deploySrc(
        chainId: number,
        order: Sdk.CrossChainOrder,
        signature: string,
        takerTraits: Sdk.TakerTraits,
        amount: bigint,
        hashLock = order.escrowExtension.hashLockInfo
    ): TransactionRequest {
        const {r, yParityAndS: vs} = Signature.from(signature)
        const {args, trait} = takerTraits.encode()
        const immutables = order.toSrcImmutables(chainId, new Sdk.Address(this.srcAddress), amount, hashLock)

        return {
            to: this.srcAddress,
            data: this.iface.encodeFunctionData('deploySrc', [
                immutables.build(),
                order.build(),
                r,
                vs,
                amount,
                trait,
                args
            ]),
            value: order.escrowExtension.srcSafetyDeposit
        }
    }

    public deployDst(immutables: Sdk.Immutables): TransactionRequest {
        return {
            to: this.dstAddress,
            data: this.iface.encodeFunctionData('deployDst', [
                immutables.build(),
                immutables.timeLocks.toSrcTimeLocks().privateCancellation
            ]),
            value: immutables.safetyDeposit
        }
    }

    public withdraw(
        side: 'src' | 'dst',
        escrow: string,
        secret: string,
        immutables: Sdk.Immutables
    ): TransactionRequest {
        return {
            to: side === 'src' ? this.srcAddress : this.dstAddress,
            data: this.iface.encodeFunctionData('withdraw', [escrow, secret, immutables.build()])
        }
    }
}

// EscrowFactory class for interacting with escrow factory contracts
class EscrowFactory {
    private iface = new Interface(ESCROW_FACTORY_ABI)

    constructor(
        private readonly provider: JsonRpcProvider,
        private readonly address: string
    ) {}

    public async getSourceImpl(): Promise<Sdk.Address> {
        return Sdk.Address.fromBigInt(
            BigInt(
                await this.provider.call({
                    to: this.address,
                    data: id('ESCROW_SRC_IMPLEMENTATION()').slice(0, 10)
                })
            )
        )
    }

    public async getDestinationImpl(): Promise<Sdk.Address> {
        return Sdk.Address.fromBigInt(
            BigInt(
                await this.provider.call({
                    to: this.address,
                    data: id('ESCROW_DST_IMPLEMENTATION()').slice(0, 10)
                })
            )
        )
    }

    public async getSrcDeployEvent(blockHash: string): Promise<[Sdk.Immutables, Sdk.DstImmutablesComplement]> {
        const event = this.iface.getEvent('SrcEscrowCreated')!
        const logs = await this.provider.getLogs({
            blockHash,
            address: this.address,
            topics: [event.topicHash]
        })

        const [data] = logs.map((l) => this.iface.decodeEventLog(event, l.data))
        const immutables = data.at(0)
        const complement = data.at(1)

        return [
            Sdk.Immutables.new({
                orderHash: immutables[0],
                hashLock: Sdk.HashLock.fromString(immutables[1]),
                maker: Sdk.Address.fromBigInt(immutables[2]),
                taker: Sdk.Address.fromBigInt(immutables[3]),
                token: Sdk.Address.fromBigInt(immutables[4]),
                amount: immutables[5],
                safetyDeposit: immutables[6],
                timeLocks: Sdk.TimeLocks.fromBigInt(immutables[7])
            }),
            Sdk.DstImmutablesComplement.new({
                maker: Sdk.Address.fromBigInt(complement[0]),
                amount: complement[1],
                token: Sdk.Address.fromBigInt(complement[2]),
                safetyDeposit: complement[3]
            })
        ]
    }
}

async function main(): Promise<void> {
    console.log('🚀 Starting Ethereum to Monad token transfer...')

    // Initialize providers
    const srcProvider = new JsonRpcProvider(CONFIG.source.url, CONFIG.source.chainId, {
        cacheTimeout: -1,
        staticNetwork: true
    })

    const dstProvider = new JsonRpcProvider(CONFIG.destination.url, CONFIG.destination.chainId, {
        cacheTimeout: -1,
        staticNetwork: true
    })

    // Initialize wallets
    const srcUser = new Wallet(USER_PRIVATE_KEY, srcProvider)
    const dstUser = new Wallet(USER_PRIVATE_KEY, dstProvider)
    const srcResolver = new Wallet(RESOLVER_PRIVATE_KEY, srcProvider)
    const dstResolver = new Wallet(RESOLVER_PRIVATE_KEY, dstProvider)

    // Initialize contract instances with pre-deployed addresses
    const srcFactory = new EscrowFactory(srcProvider, CONFIG.source.escrowFactory)
    const dstFactory = new EscrowFactory(dstProvider, CONFIG.destination.escrowFactory)

    // Setup token approvals (assumes user already has tokens)
    await setupTokenApprovals(srcUser)

    // Create and execute the cross-chain swap
    await executeSwap(
        srcUser,
        srcResolver,
        dstResolver,
        dstUser,
        srcFactory,
        dstFactory,
        CONFIG.source.escrowFactory,
        CONFIG.source.resolver,
        CONFIG.destination.resolver
    )

    console.log('✅ Transfer completed successfully!')
}

async function setupTokenApprovals(srcUser: Wallet): Promise<void> {
    console.log('💰 Setting up token approvals...')

    // Approve USDC for limit order protocol on source chain
    await srcUser.approveToken(CONFIG.source.tokens.USDC.address, CONFIG.source.limitOrderProtocol, MaxUint256)

    console.log('✅ Token approvals completed')
}

async function executeSwap(
    srcUser: Wallet,
    srcResolver: Wallet,
    dstResolver: Wallet,
    dstUser: Wallet,
    srcFactory: EscrowFactory,
    dstFactory: EscrowFactory,
    srcEscrowFactory: string,
    srcResolverAddress: string,
    dstResolverAddress: string
): Promise<void> {
    console.log('🔄 Executing cross-chain swap...')

    // Create secret for the swap
    const secret = uint8ArrayToHex(randomBytes(32))
    const srcTimestamp = BigInt((await srcUser.provider.getBlock('latest'))!.timestamp)

    // Create cross-chain order
    const order = Sdk.CrossChainOrder.new(
        new Address(srcEscrowFactory),
        {
            salt: Sdk.randBigInt(1000n),
            maker: new Address(await srcUser.getAddress()),
            makingAmount: parseUnits('100', 6), // 100 USDC
            takingAmount: parseUnits('99', 6), // 99 USDC (1% fee)
            makerAsset: new Address(CONFIG.source.tokens.USDC.address),
            takerAsset: new Address(CONFIG.destination.tokens.USDC.address)
        },
        {
            hashLock: Sdk.HashLock.forSingleFill(secret),
            timeLocks: Sdk.TimeLocks.new({
                srcWithdrawal: 10n,
                srcPublicWithdrawal: 120n,
                srcCancellation: 121n,
                srcPublicCancellation: 122n,
                dstWithdrawal: 10n,
                dstPublicWithdrawal: 100n,
                dstCancellation: 101n
            }),
            srcChainId: CONFIG.source.chainId,
            dstChainId: CONFIG.destination.chainId,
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
                    address: new Address(srcResolverAddress),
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

    const signature = await srcUser.signOrder(CONFIG.source.chainId, order)
    const orderHash = order.getOrderHash(CONFIG.source.chainId)

    console.log(`📋 Order created: ${orderHash}`)

    // Create resolver contract instance
    const resolverContract = new Resolver(srcResolverAddress, dstResolverAddress)

    // Fill order on source chain
    console.log(`[${CONFIG.source.chainId}] Filling order ${orderHash}`)
    const fillAmount = order.makingAmount
    const {txHash: orderFillHash, blockHash: srcDeployBlock} = await srcResolver.send(
        resolverContract.deploySrc(
            CONFIG.source.chainId,
            order,
            signature,
            Sdk.TakerTraits.default()
                .setExtension(order.extension)
                .setAmountMode(Sdk.AmountMode.maker)
                .setAmountThreshold(order.takingAmount),
            fillAmount
        )
    )

    console.log(`✅ Order filled on source chain: ${orderFillHash}`)

    // Get escrow event from source chain
    const srcEscrowEvent = await srcFactory.getSrcDeployEvent(srcDeployBlock)

    // Deploy on destination chain
    const dstImmutables = srcEscrowEvent[0].withComplement(srcEscrowEvent[1]).withTaker(new Address(dstResolverAddress))

    console.log(`[${CONFIG.destination.chainId}] Depositing ${dstImmutables.amount} for order ${orderHash}`)
    const {txHash: dstDepositHash, blockTimestamp: dstDeployedAt} = await dstResolver.send(
        resolverContract.deployDst(dstImmutables)
    )

    console.log(`✅ Deposit created on destination chain: ${dstDepositHash}`)

    // Calculate escrow addresses
    const ESCROW_SRC_IMPLEMENTATION = await srcFactory.getSourceImpl()
    const ESCROW_DST_IMPLEMENTATION = await dstFactory.getDestinationImpl()

    const srcEscrowAddress = new Sdk.EscrowFactory(new Address(srcEscrowFactory)).getSrcEscrowAddress(
        srcEscrowEvent[0],
        ESCROW_SRC_IMPLEMENTATION
    )

    const dstEscrowAddress = new Sdk.EscrowFactory(new Address(srcEscrowFactory)).getDstEscrowAddress(
        srcEscrowEvent[0],
        srcEscrowEvent[1],
        dstDeployedAt,
        new Address(dstResolverAddress),
        ESCROW_DST_IMPLEMENTATION
    )

    // Wait for finality lock to pass
    console.log('⏳ Waiting for finality lock...')
    await new Promise((resolve) => setTimeout(resolve, 11000))

    // Withdraw on destination chain (user receives tokens)
    console.log(`[${CONFIG.destination.chainId}] Withdrawing funds for user from ${dstEscrowAddress}`)
    await dstResolver.send(
        resolverContract.withdraw('dst', dstEscrowAddress.toString(), secret, dstImmutables.withDeployedAt(dstDeployedAt))
    )

    // Withdraw on source chain (resolver receives tokens)
    console.log(`[${CONFIG.source.chainId}] Withdrawing funds for resolver from ${srcEscrowAddress}`)
    const {txHash: resolverWithdrawHash} = await srcResolver.send(
        resolverContract.withdraw('src', srcEscrowAddress.toString(), secret, srcEscrowEvent[0])
    )

    console.log(`✅ Resolver withdrawal completed: ${resolverWithdrawHash}`)

    // Check final balances
    console.log('📊 Final balance check...')
    const srcUserBalance = await srcUser.tokenBalance(CONFIG.source.tokens.USDC.address)
    const dstUserBalance = await dstUser.tokenBalance(CONFIG.destination.tokens.USDC.address)

    console.log(`💰 Source chain user USDC balance: ${srcUserBalance.toString()}`)
    console.log(`💰 Destination chain user USDC balance: ${dstUserBalance.toString()}`)
}

// Error handling
process.on('unhandledRejection', (error) => {
    console.error('❌ Unhandled rejection:', error)
    process.exit(1)
})

// Run the script
if (require.main === module) {
    main().catch((error) => {
        console.error('❌ Script failed:', error)
        process.exit(1)
    })
}