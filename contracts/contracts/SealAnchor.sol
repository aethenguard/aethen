// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title SealAnchor
/// @notice Append-only on-chain witness for seal roots. A workspace has an owner and one sealer key.
///         The sealer writes at most one Merkle root per period, and a written root can never change.
contract SealAnchor {
    struct Workspace {
        address owner;
        address sealer;
    }

    struct Root {
        bytes32 root;
        uint32 count;
    }

    mapping(bytes32 => Workspace) public workspaces;
    mapping(bytes32 => mapping(uint64 => Root)) private _roots;

    event WorkspaceRegistered(bytes32 indexed workspaceId, address indexed owner, address sealer);
    event SealerRotated(bytes32 indexed workspaceId, address indexed oldSealer, address indexed newSealer);
    event RootAnchored(bytes32 indexed workspaceId, uint64 indexed hourStart, bytes32 root, uint32 count);

    error WorkspaceTaken();
    error NotOwner();
    error NotSealer();
    error AlreadyAnchored();
    error ZeroValue();

    /// @notice Claim a workspace id. The caller becomes its owner.
    function registerWorkspace(bytes32 workspaceId, address sealer) external {
        if (sealer == address(0)) revert ZeroValue();
        if (workspaces[workspaceId].owner != address(0)) revert WorkspaceTaken();
        workspaces[workspaceId] = Workspace({owner: msg.sender, sealer: sealer});
        emit WorkspaceRegistered(workspaceId, msg.sender, sealer);
    }

    /// @notice Replace a leaked or retired sealer key. Owner only.
    function rotateSealer(bytes32 workspaceId, address newSealer) external {
        Workspace storage ws = workspaces[workspaceId];
        if (msg.sender != ws.owner) revert NotOwner();
        if (newSealer == address(0)) revert ZeroValue();
        address old = ws.sealer;
        ws.sealer = newSealer;
        emit SealerRotated(workspaceId, old, newSealer);
    }

    /// @notice Record the Merkle root of one closed period. Reverts if the period already has a root.
    function anchorRoot(bytes32 workspaceId, uint64 hourStart, bytes32 merkleRoot, uint32 entryCount) external {
        address sealer = workspaces[workspaceId].sealer;
        if (sealer == address(0) || msg.sender != sealer) revert NotSealer();
        if (merkleRoot == bytes32(0) || entryCount == 0) revert ZeroValue();
        Root storage slot = _roots[workspaceId][hourStart];
        if (slot.root != bytes32(0)) revert AlreadyAnchored();
        slot.root = merkleRoot;
        slot.count = entryCount;
        emit RootAnchored(workspaceId, hourStart, merkleRoot, entryCount);
    }

    function getRoot(bytes32 workspaceId, uint64 hourStart) external view returns (bytes32 root, uint32 count) {
        Root storage r = _roots[workspaceId][hourStart];
        return (r.root, r.count);
    }
}
