#!/bin/zsh

set -e # exit on error

# Source the .env file to load the variables
if [ -f .env ]; then
    source .env
else
    echo "Error: .env file not found"
    exit 1
fi

# Define the chain configurations
typeset -A chains
chains["monad"]="https://testnet-rpc.monad.xyz"

rpc_url="${chains["$1"]}"
if [ -z "$rpc_url" ]; then
    echo "Chain not found"
    exit 1
fi
echo "Provided chain: $1"
echo "RPC URL: $rpc_url"

keystore="$HOME/.foundry/keystores/$2"
echo "Keystore: $keystore"
if [ -e "$keystore" ]; then
    echo "Keystore provided"
else
    echo "Keystore not provided"
    exit 1
fi

forge script script/DeployFeeToken.s.sol:DeployFeeToken --fork-url $rpc_url --keystore $keystore --broadcast -vvvv


