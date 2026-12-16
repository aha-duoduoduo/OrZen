import Foundation

enum MinimalONNXBuilder {
    /// Builds `y = Add(x, b)` with shape `[1, bias.count]`.
    static func makeAddModel(bias: [Float]) -> Data {
        var rawBias = Data()
        for f in bias {
            var bits = f.bitPattern.littleEndian
            withUnsafeBytes(of: &bits) { rawBias.append(contentsOf: $0) }
        }
        let initTensor = pbMessage([
            pbVarint(1, 1),
            pbVarint(1, UInt64(bias.count)),
            pbVarint(2, 1), // FLOAT
            pbString(8, "b"),
            pbBytes(9, rawBias),
        ])
        let node = pbMessage([
            pbString(1, "x"),
            pbString(1, "b"),
            pbString(2, "y"),
            pbString(4, "Add"),
        ])
        let shape: [Int64] = [1, Int64(bias.count)]
        let graph = pbMessage([
            pbBytes(1, node),
            pbString(2, "add_graph"),
            pbBytes(5, initTensor),
            pbBytes(11, valueInfo(name: "x", dims: shape)),
            pbBytes(12, valueInfo(name: "y", dims: shape)),
        ])
        return wrapModel(graph: graph)
    }

    /// Builds a 1-layer KV test model:
    /// inputs: `x [1,1,H,D]`, `past_k_0 [1,L,H,D]`, `past_v_0 [1,L,H,D]`
    /// outputs: `logits = Add(past_k_0, past_v_0)`, `present_k_0 = Identity(x)`, `present_v_0 = Identity(x)`
    static func makeKVModel(maxLen: Int64, kvHeads: Int64, headDim: Int64) -> Data {
        let stepShape: [Int64] = [1, 1, kvHeads, headDim]
        let kvShape: [Int64] = [1, maxLen, kvHeads, headDim]
        let addNode = pbMessage([
            pbString(1, "past_k_0"),
            pbString(1, "past_v_0"),
            pbString(2, "logits"),
            pbString(4, "Add"),
        ])
        let idK = pbMessage([pbString(1, "x"), pbString(2, "present_k_0"), pbString(4, "Identity")])
        let idV = pbMessage([pbString(1, "x"), pbString(2, "present_v_0"), pbString(4, "Identity")])
        let graph = pbMessage([
            pbBytes(1, addNode),
            pbBytes(1, idK),
            pbBytes(1, idV),
            pbString(2, "kv_graph"),
            pbBytes(11, valueInfo(name: "x", dims: stepShape)),
            pbBytes(11, valueInfo(name: "past_k_0", dims: kvShape)),
            pbBytes(11, valueInfo(name: "past_v_0", dims: kvShape)),
            pbBytes(12, valueInfo(name: "logits", dims: kvShape)),
            pbBytes(12, valueInfo(name: "present_k_0", dims: stepShape)),
            pbBytes(12, valueInfo(name: "present_v_0", dims: stepShape)),
        ])
        return wrapModel(graph: graph)
    }

    /// Builds a 1-layer KV model whose delta outputs have batch dimension 2 instead of 1.
    static func makeMismatchedBatchKVModel(maxLen: Int64, kvHeads: Int64, headDim: Int64) -> Data {
        let stepShape: [Int64] = [2, 1, kvHeads, headDim]
        let kvShape: [Int64] = [1, maxLen, kvHeads, headDim]
        let addNode = pbMessage([
            pbString(1, "past_k_0"),
            pbString(1, "past_v_0"),
            pbString(2, "logits"),
            pbString(4, "Add"),
        ])
        let idK = pbMessage([pbString(1, "x"), pbString(2, "present_k_0"), pbString(4, "Identity")])
        let idV = pbMessage([pbString(1, "x"), pbString(2, "present_v_0"), pbString(4, "Identity")])
        let graph = pbMessage([
            pbBytes(1, addNode),
            pbBytes(1, idK),
            pbBytes(1, idV),
            pbString(2, "kv_bad_batch_graph"),
            pbBytes(11, valueInfo(name: "x", dims: stepShape)),
            pbBytes(11, valueInfo(name: "past_k_0", dims: kvShape)),
            pbBytes(11, valueInfo(name: "past_v_0", dims: kvShape)),
            pbBytes(12, valueInfo(name: "logits", dims: kvShape)),
            pbBytes(12, valueInfo(name: "present_k_0", dims: stepShape)),
            pbBytes(12, valueInfo(name: "present_v_0", dims: stepShape)),
        ])
        return wrapModel(graph: graph)
    }

    /// Builds a 1-layer KV model whose delta outputs are FLOAT16 while past_k/past_v are FLOAT32.
    static func makeFloat16DeltaKVModel(maxLen: Int64, kvHeads: Int64, headDim: Int64) -> Data {
        let stepShape: [Int64] = [1, 1, kvHeads, headDim]
        let kvShape: [Int64] = [1, maxLen, kvHeads, headDim]
        let addNode = pbMessage([
            pbString(1, "past_k_0"),
            pbString(1, "past_v_0"),
            pbString(2, "logits"),
            pbString(4, "Add"),
        ])
        let toFP16Attr = pbMessage([
            pbString(1, "to"),
            pbVarint(3, 10), // FLOAT16
            pbVarint(20, 2), // AttributeType.INT
        ])
        let castK = pbMessage([
            pbString(1, "x"),
            pbString(2, "present_k_0"),
            pbString(4, "Cast"),
            pbBytes(5, toFP16Attr),
        ])
        let castV = pbMessage([
            pbString(1, "x"),
            pbString(2, "present_v_0"),
            pbString(4, "Cast"),
            pbBytes(5, toFP16Attr),
        ])
        let graph = pbMessage([
            pbBytes(1, addNode),
            pbBytes(1, castK),
            pbBytes(1, castV),
            pbString(2, "kv_fp16_delta_graph"),
            pbBytes(11, valueInfo(name: "x", dims: stepShape)),
            pbBytes(11, valueInfo(name: "past_k_0", dims: kvShape)),
            pbBytes(11, valueInfo(name: "past_v_0", dims: kvShape)),
            pbBytes(12, valueInfo(name: "logits", dims: kvShape)),
            pbBytes(12, valueInfo(name: "present_k_0", dims: stepShape, elemType: 10)),
            pbBytes(12, valueInfo(name: "present_v_0", dims: stepShape, elemType: 10)),
        ])
        return wrapModel(graph: graph)
    }

    private static func wrapModel(graph: Data) -> Data {
        let opset = pbMessage([pbVarint(2, 13)])
        return pbMessage([
            pbVarint(1, 7),
            pbBytes(7, graph),
            pbBytes(8, opset),
        ])
    }

    private static func valueInfo(name: String, dims: [Int64], elemType: UInt64 = 1) -> Data {
        let shape = pbMessage(dims.map { d in pbBytes(1, pbMessage([pbVarint(1, UInt64(d))])) })
        let tensor = pbMessage([pbVarint(1, elemType), pbBytes(2, shape)])
        let typeProto = pbMessage([pbBytes(1, tensor)])
        return pbMessage([pbString(1, name), pbBytes(2, typeProto)])
    }

    private static func pbMessage(_ parts: [Data]) -> Data {
        var out = Data()
        for p in parts { out.append(p) }
        return out
    }
    private static func pbVarint(_ field: UInt64, _ value: UInt64) -> Data {
        var d = Data()
        encodeVarint(&d, (field << 3) | 0)
        encodeVarint(&d, value)
        return d
    }
    private static func pbBytes(_ field: UInt64, _ bytes: Data) -> Data {
        var d = Data()
        encodeVarint(&d, (field << 3) | 2)
        encodeVarint(&d, UInt64(bytes.count))
        d.append(bytes)
        return d
    }
    private static func pbString(_ field: UInt64, _ s: String) -> Data {
        pbBytes(field, Data(s.utf8))
    }
    private static func encodeVarint(_ out: inout Data, _ v: UInt64) {
        var x = v
        while x >= 0x80 {
            out.append(UInt8((x & 0x7F) | 0x80))
            x >>= 7
        }
        out.append(UInt8(x))
    }
}
