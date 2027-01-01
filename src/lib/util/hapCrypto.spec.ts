import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import { beforeEach, describe, it } from 'node:test'

import { HAPEncryption } from './eventedhttp.js'
import * as hapCrypto from './hapCrypto.js'

function fromHex(hex: string): Buffer {
  return Buffer.from(hex.trim().replace(/ /g, ''), 'hex')
}

/*
 * This test is not to there to test the underlying node crypto / openssl implementation (this is tested well enough)
 * but rather to give some easy validation for future modifications somebody might be doing.
 */

describe('hapCrypto', () => {
  describe('chacha20-poly1305', () => {
    const key = fromHex('09b29329 4514f14e e8437501 674e268f 7d85b193 85d38b54 8f5be259 c678fb52')
    const input = fromHex(
      '48545450 2f312e31 20323030 204f4b0d 0a436f6e 74656e74 2d547970 653a2061 70706c69 636174696f6e2f68 61702b6a'
      + '736f6e0d 0a446174 653a2053 756e2c20 31392041 70722032 30323020 31363a32 323a3238 20474d54 0d0a436f 6e6e6563'
      + '74696f6e 3a206b65 65702d61 6c697665 0d0a5472 616e7366 65722d45 6e636f64 696e673a 20636875 6e6b6564 0d0a0d0a'
      + '33350d0a 7b226368 61726163 74657269 73746963 73223a5b 7b226169 64223a31 2c226969 64223a39 2c227661 6c756522'
      + '3a66616c 73657d5d 7d0d0a30 0d0a0d0a',
    )
    const nonce = fromHex('08000000 00000000')
    const aad = fromHex('d000')
    const tag = fromHex('8e4c1272 16827838 8a155757 d34a851a')
    const output = fromHex(
      '6e62d95a 0811739b f21f4135 00da6a77 a5eb013f d9fe70ce 1c7a4c95 c06eee64 7ffe2dd6 ab58bce8 6d911959 4a11defa'
      + 'e4162a4e 9d3240ca 36956854 e6150377 b54e4ac9 f98d7607 4331ac06 54e0abaa 76006d43 aecb3638 60952e58 3708ca26'
      + '959bccf9 4bb255de 31286989 faf82ec6 99cf7abe dc4c3544 210b1e35 4d323a72 ed197d1b e584a1d6 42931ced e20376d8'
      + '31bb3eea 7d3b307c 432d5b10 9b30b1cf 3e0bba23 712695a6 9e6e66b9 7db4ac45 3c49c6de 2c5b3139 ca5c9fef 07bf805d'
      + '8cc99047 ad94b0cf 33eac227 b1211074',
    )

    it('should encrypt chacha20-poly1305 correctly', () => {
      const encrypted = hapCrypto.chacha20_poly1305_encryptAndSeal(key, nonce, aad, input)
      assert.equal(encrypted.ciphertext.toString('hex'), output.toString('hex'))
      assert.equal(encrypted.authTag.toString('hex'), tag.toString('hex'))
    })

    it('should decrypt chacha20-poly1305 correctly', () => {
      const plaintext = hapCrypto.chacha20_poly1305_decryptAndVerify(key, nonce, aad, output, tag)
      assert.equal(plaintext.toString('hex'), input.toString('hex'))
    })

    it('should fail verification on manipulated data', () => {
      const manipulated = Buffer.alloc(output.length)
      output.copy(manipulated)
      manipulated[3] = 5

      assert.throws(() => hapCrypto.chacha20_poly1305_decryptAndVerify(key, nonce, aad, manipulated, tag))
    })
  })

  describe('HKDF', () => {
    it('should calculate test vector correctly', () => {
      const ikm = fromHex('0b0b0b0b 0b0b0b0b 0b0b0b0b 0b0b0b0b 0b0b0b0b 0b0b')
      const salt = fromHex('00010203 04050607 08090a0b 0c')
      const info = Buffer.alloc(0)

      const result = fromHex('f81b8748 1a18b664 936daeb2 22f58cba 0ebc55f5 c85996b9 f1cb396c 327b70bb')

      const hkdf = hapCrypto.HKDF('sha512', salt, ikm, info, 32)
      assert.equal(hkdf.toString('hex'), result.toString('hex'))
    })
  })

  describe('HKDF with the values the futoin-hkdf package gave', () => {
    // computed with futoin-hkdf 1.5.3 before it was replaced by the hkdf of Node.js
    for (const [hash, salt, ikm, info, expected] of [
      [
        'sha512',
        'Pair-Verify-Encrypt-Salt',
        'secret-material-0123456789',
        'Pair-Verify-Encrypt-Info',
        'a14c41958343c24ffd21ed0d3043177a95f44ea61e3cd5419fc5cd7db1ec785c',
      ],
      [
        'sha512',
        'Control-Salt',
        'x'.repeat(32),
        'Control-Read-Encryption-Key',
        'c4b1e191c01ca57b434b9044ca128c3ecaacffe11b86fd5721f79e1f4ae7a129',
      ],
      [
        'sha256',
        'salt',
        'ikm',
        '',
        '3e9e116c61874b3d590acaf28c914b6a',
      ],
    ]) {
      it(`should derive the same ${hash} key for the salt "${salt}"`, () => {
        const key = hapCrypto.HKDF(hash, Buffer.from(salt), Buffer.from(ikm), Buffer.from(info), expected.length / 2)

        assert.ok(key instanceof Buffer)
        assert.equal(key.toString('hex'), expected)
      })
    }

    it('should accept an empty salt and a size of 64 bytes', () => {
      const key = hapCrypto.HKDF('sha512', Buffer.alloc(0), Buffer.from('ikm'), Buffer.from('info'), 64)

      assert.equal(key.length, 64)
      assert.equal(key.toString('hex').startsWith('3a602ee52593d4f927d57495b18ea66a5f4cf7dfdb1a7ddaf22459db5d3da294'), true)
    })
  })

  describe('layer encryption', () => {
    let serverEncryption: HAPEncryption
    let clientEncryption: HAPEncryption

    const message0 = Buffer.from('Hello World')
    const message1 = Buffer.from('Hello Mars')
    const message2 = Buffer.from('Foo')
    const message3 = Buffer.from('Bar')

    beforeEach(() => {
      const salt = Buffer.from('Test-Salt')
      const readInfo = Buffer.from('Control-Read-Encryption-Key')
      const writeInfo = Buffer.from('Control-Write-Encryption-Key')

      const sharedSecret = crypto.randomBytes(32)

      const accessoryToControllerKey = hapCrypto.HKDF('sha512', salt, sharedSecret, readInfo, 32)
      const controllerToAccessoryKey = hapCrypto.HKDF('sha512', salt, sharedSecret, writeInfo, 32)

      const empty = Buffer.alloc(0)
      serverEncryption = new HAPEncryption(empty, empty, empty, sharedSecret, empty)
      clientEncryption = new HAPEncryption(empty, empty, empty, sharedSecret, empty)

      serverEncryption.accessoryToControllerKey = accessoryToControllerKey
      serverEncryption.controllerToAccessoryKey = controllerToAccessoryKey

      clientEncryption.accessoryToControllerKey = controllerToAccessoryKey
      clientEncryption.controllerToAccessoryKey = accessoryToControllerKey
    })

    it('simple encryption and decryption', () => {
      const encrypted = hapCrypto.layerEncrypt(message0, serverEncryption)

      const decrypted = hapCrypto.layerDecrypt(encrypted, clientEncryption)
      assert.deepEqual(decrypted, message0)
    })

    it('multiple frames encryption and decryption', () => {
      const encrypted0 = hapCrypto.layerEncrypt(message0, serverEncryption)
      const encrypted1 = hapCrypto.layerEncrypt(message1, serverEncryption)
      const encrypted2 = hapCrypto.layerEncrypt(message2, serverEncryption)

      const decrypted = hapCrypto.layerDecrypt(Buffer.concat([encrypted0, encrypted1, encrypted2]), clientEncryption)
      assert.deepEqual(decrypted, Buffer.concat([message0, message1, message2]))
    })

    it('multiple frames encryption and decryption intertwined', () => {
      const S_encrypted0 = hapCrypto.layerEncrypt(message0, serverEncryption)
      const S_encrypted1 = hapCrypto.layerEncrypt(message1, serverEncryption)
      const S_encrypted2 = hapCrypto.layerEncrypt(message2, serverEncryption)

      const C_encrypted0 = hapCrypto.layerEncrypt(message1, clientEncryption)
      const C_encrypted1 = hapCrypto.layerEncrypt(message3, clientEncryption)

      const S_decrypted = hapCrypto.layerDecrypt(Buffer.concat([S_encrypted0, S_encrypted1, S_encrypted2]), clientEncryption)
      assert.deepEqual(S_decrypted, Buffer.concat([message0, message1, message2]))

      const C_decrypted = hapCrypto.layerDecrypt(Buffer.concat([C_encrypted0, C_encrypted1]), serverEncryption)
      assert.deepEqual(C_decrypted, Buffer.concat([message1, message3]))
    })

    it('large message encryption and decryption (multi-chunk)', () => {
      // Message larger than 0x400 (1024) bytes forces multiple chunks
      const largeMessage = crypto.randomBytes(3000)
      const encrypted = hapCrypto.layerEncrypt(largeMessage, serverEncryption)
      const decrypted = hapCrypto.layerDecrypt(encrypted, clientEncryption)
      assert.deepEqual(decrypted, largeMessage)
    })

    it('incomplete frames decryption; first', () => {
      const S_encrypted0 = hapCrypto.layerEncrypt(message0, serverEncryption)
      const S_encrypted1 = hapCrypto.layerEncrypt(message1, serverEncryption)
      const S_encrypted2 = hapCrypto.layerEncrypt(message2, serverEncryption)

      const C_encrypted0 = hapCrypto.layerEncrypt(message2, clientEncryption)
      const C_encrypted1 = hapCrypto.layerEncrypt(message3, clientEncryption)

      assert.deepEqual(hapCrypto.layerDecrypt(C_encrypted0.subarray(0, 5), serverEncryption), Buffer.alloc(0))

      const S_decrypted0 = hapCrypto.layerDecrypt(
        Buffer.concat([
          S_encrypted0,
          S_encrypted1.subarray(0, 5),
        ]),
        clientEncryption,
      )
      assert.deepEqual(S_decrypted0, message0)

      const C_decrypted = hapCrypto.layerDecrypt(
        Buffer.concat([
          C_encrypted0.subarray(5),
          C_encrypted1,
        ]),
        serverEncryption,
      )
      assert.deepEqual(C_decrypted, Buffer.concat([message2, message3]))

      const S_decrypted1 = hapCrypto.layerDecrypt(
        Buffer.concat([
          S_encrypted1.subarray(5),
          S_encrypted2,
        ]),
        clientEncryption,
      )
      assert.deepEqual(S_decrypted1, Buffer.concat([message1, message2]))
    })

    it('incomplete frames decryption; split within the length header', () => {
      const encrypted = Buffer.concat([
        hapCrypto.layerEncrypt(message0, serverEncryption),
        hapCrypto.layerEncrypt(message1, serverEncryption),
      ])
      const splitAt = 2 + message0.length + 16 + 1 // the first byte of the second frame's length header

      assert.deepEqual(hapCrypto.layerDecrypt(encrypted.subarray(0, splitAt), clientEncryption), message0)
      assert.deepEqual(hapCrypto.layerDecrypt(encrypted.subarray(splitAt), clientEncryption), message1)
    })
  })

  describe('curve25519', () => {
    // RFC 7748, section 6.1
    const alicePrivate = fromHex('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a')
    const alicePublic = fromHex('8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a')
    const bobPrivate = fromHex('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb')
    const bobPublic = fromHex('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f')
    const shared = fromHex('4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742')

    it('should compute the shared secret of the RFC 7748 test vector', () => {
      assert.deepEqual(Buffer.from(hapCrypto.generateCurve25519SharedSecKey(alicePrivate, bobPublic)), shared)
      assert.deepEqual(Buffer.from(hapCrypto.generateCurve25519SharedSecKey(bobPrivate, alicePublic)), shared)
    })

    // RFC 7748, section 5.2: its X25519 vectors, and the value after one iteration of its iterated test, whose scalar and u-coordinate are each the base point.
    for (const { name, output, scalar, u } of [
      {
        name: 'the first vector',
        scalar: 'a546e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449ac4',
        u: 'e6db6867583030db3594c1a424b15f7c726624ec26b3353b10a903a6d0ab1c4c',
        output: 'c3da55379de9c6908e94ea4df28d084f32eccf03491c71f754b4075577a28552',
      },
      {
        name: 'the second vector',
        scalar: '4b66e9d4d1b4673c5ad22691957d6af5c11b6421e0ea01d42ca4169e7918ba0d',
        u: 'e5210f12786811d3f4b7959d0538ae2c31dbe7106fc03c3efc4cd549c715a493',
        output: '95cbde9476e8907d7aade45cb4b873f88b595a68799fa152e6f8f7647aac7957',
      },
      {
        name: 'one iteration',
        scalar: '0900000000000000000000000000000000000000000000000000000000000000',
        u: '0900000000000000000000000000000000000000000000000000000000000000',
        output: '422c8e7a6227d7bca1350b3e2bb7279f7897b87bb6854b783c60e80311ae3079',
      },
    ]) {
      it(`should compute the output u-coordinate of ${name} of RFC 7748, section 5.2`, () => {
        assert.deepEqual(Buffer.from(hapCrypto.generateCurve25519SharedSecKey(fromHex(scalar), fromHex(u))), fromHex(output))
      })
    }

    it('should generate key pairs whose public key belongs to the secret key', () => {
      // RFC 7748, section 6.1, defines a public key as the secret key's product with the base point, 9 followed by zeros.
      const basePoint = Buffer.concat([
        Buffer.of(9),
        Buffer.alloc(31),
      ])

      for (let i = 0; i < 10; i++) {
        const keyPair = hapCrypto.generateCurve25519KeyPair()
        assert.equal(keyPair.secretKey.length, 32)
        assert.deepEqual(Buffer.from(keyPair.publicKey), Buffer.from(hapCrypto.generateCurve25519SharedSecKey(keyPair.secretKey, basePoint)))
      }
    })

    it('should generate key pairs that agree on one shared secret', () => {
      for (let i = 0; i < 10; i++) {
        const ours = hapCrypto.generateCurve25519KeyPair()
        const theirs = hapCrypto.generateCurve25519KeyPair()
        assert.deepEqual(
          Buffer.from(hapCrypto.generateCurve25519SharedSecKey(ours.secretKey, theirs.publicKey)),
          Buffer.from(hapCrypto.generateCurve25519SharedSecKey(theirs.secretKey, ours.publicKey)),
        )
      }
    })

    it('should return zeros for a public key of small order', () => {
      const secretKey = hapCrypto.generateCurve25519KeyPair().secretKey
      // points of small order (0, 1, a point of order 8, p - 1)
      const smallOrder = [
        '0000000000000000000000000000000000000000000000000000000000000000',
        '0100000000000000000000000000000000000000000000000000000000000000',
        'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
        'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
      ].map(fromHex)
      for (const publicKey of smallOrder) {
        assert.deepEqual(Buffer.from(hapCrypto.generateCurve25519SharedSecKey(secretKey, publicKey)), Buffer.alloc(32))
      }
    })

    it('should reject keys of the wrong size', () => {
      assert.throws(() => hapCrypto.generateCurve25519SharedSecKey(Buffer.alloc(31), alicePublic))
      assert.throws(() => hapCrypto.generateCurve25519SharedSecKey(alicePrivate, Buffer.alloc(33)))
    })
  })

  describe('ed25519', () => {
    // Every vector of section 7.1 of RFC 8032.
    for (const { name, message, publicKey, seed, signature } of [
      {
        name: 'TEST 1',
        seed: '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
        publicKey: 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
        message: '',
        signature: 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
      },
      {
        name: 'TEST 2',
        seed: '4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb',
        publicKey: '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c',
        message: '72',
        signature: '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00',
      },
      {
        name: 'TEST 3',
        seed: 'c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7',
        publicKey: 'fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025',
        message: 'af82',
        signature: '6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a',
      },
      {
        name: 'TEST 1024',
        seed: 'f5e5767cf153319517630f226876b86c8160cc583bc013744c6bf255f5cc0ee5',
        publicKey: '278117fc144c72340f67d0f2316e8386ceffbf2b2428c9c51fef7c597f1d426e',
        message: [
          '08b8b2b733424243760fe426a4b54908632110a66c2f6591eabd3345e3e4eb98fa6e264bf09efe12ee50f8f54e9f77b1e355f6c50544e23fb1433ddf73be84d8',
          '79de7c0046dc4996d9e773f4bc9efe5738829adb26c81b37c93a1b270b20329d658675fc6ea534e0810a4432826bf58c941efb65d57a338bbd2e26640f89ffbc',
          '1a858efcb8550ee3a5e1998bd177e93a7363c344fe6b199ee5d02e82d522c4feba15452f80288a821a579116ec6dad2b3b310da903401aa62100ab5d1a36553e',
          '06203b33890cc9b832f79ef80560ccb9a39ce767967ed628c6ad573cb116dbefefd75499da96bd68a8a97b928a8bbc103b6621fcde2beca1231d206be6cd9ec7',
          'aff6f6c94fcd7204ed3455c68c83f4a41da4af2b74ef5c53f1d8ac70bdcb7ed185ce81bd84359d44254d95629e9855a94a7c1958d1f8ada5d0532ed8a5aa3fb2',
          'd17ba70eb6248e594e1a2297acbbb39d502f1a8c6eb6f1ce22b3de1a1f40cc24554119a831a9aad6079cad88425de6bde1a9187ebb6092cf67bf2b13fd65f270',
          '88d78b7e883c8759d2c4f5c65adb7553878ad575f9fad878e80a0c9ba63bcbcc2732e69485bbc9c90bfbd62481d9089beccf80cfe2df16a2cf65bd92dd597b07',
          '07e0917af48bbb75fed413d238f5555a7a569d80c3414a8d0859dc65a46128bab27af87a71314f318c782b23ebfe808b82b0ce26401d2e22f04d83d1255dc51a',
          'ddd3b75a2b1ae0784504df543af8969be3ea7082ff7fc9888c144da2af58429ec96031dbcad3dad9af0dcbaaaf268cb8fcffead94f3c7ca495e056a9b47acdb7',
          '51fb73e666c6c655ade8297297d07ad1ba5e43f1bca32301651339e22904cc8c42f58c30c04aafdb038dda0847dd988dcda6f3bfd15c4b4c4525004aa06eeff8',
          'ca61783aacec57fb3d1f92b0fe2fd1a85f6724517b65e614ad6808d6f6ee34dff7310fdc82aebfd904b01e1dc54b2927094b2db68d6f903b68401adebf5a7e08',
          'd78ff4ef5d63653a65040cf9bfd4aca7984a74d37145986780fc0b16ac451649de6188a7dbdf191f64b5fc5e2ab47b57f7f7276cd419c17a3ca8e1b939ae49e4',
          '88acba6b965610b5480109c8b17b80e1b7b750dfc7598d5d5011fd2dcc5600a32ef5b52a1ecc820e308aa342721aac0943bf6686b64b2579376504ccc493d97e',
          '6aed3fb0f9cd71a43dd497f01f17c0e2cb3797aa2a2f256656168e6c496afc5fb93246f6b1116398a346f1a641f3b041e989f7914f90cc2c7fff357876e506b5',
          '0d334ba77c225bc307ba537152f3f1610e4eafe595f6d9d90d11faa933a15ef1369546868a7f3a45a96768d40fd9d03412c091c6315cf4fde7cb68606937380d',
          'b2eaaa707b4c4185c32eddcdd306705e4dc1ffc872eeee475a64dfac86aba41c0618983f8741c5ef68d3a101e8a3b8cac60c905c15fc910840b94c00a0b9d0',
        ].join(''),
        signature: '0aab4c900501b3e24d7cdf4663326a3a87df5e4843b2cbdb67cbf6e460fec350aa5371b1508f9f4528ecea23c436d94b5e8fcd4f681e30a6ac00a9704a188a03',
      },
      {
        name: 'TEST SHA(abc)',
        seed: '833fe62409237b9d62ec77587520911e9a759cec1d19755b7da901b96dca3d42',
        publicKey: 'ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf',
        message: 'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f',
        signature: 'dc2a4459e7369633a52b1bf277839a00201009a3efbf3ecb69bea2186c26b58909351fc9ac90b3ecfdfbc7c66431e0303dca179c138ac17ad9bef1177331a704',
      },
    ]) {
      it(`should sign and verify ${name} of RFC 8032, section 7.1`, () => {
        assert.deepEqual(hapCrypto.ed25519Sign(fromHex(message), fromHex(seed + publicKey)), fromHex(signature))
        assert.equal(hapCrypto.ed25519Verify(fromHex(message), fromHex(signature), fromHex(publicKey)), true)
      })
    }

    it('should generate key pairs whose secret key ends in the public key, which verifies what it signs', () => {
      for (let i = 0; i < 10; i++) {
        const keyPair = hapCrypto.generateEd25519KeyPair()
        const message = crypto.randomBytes(i * 17)
        assert.equal(keyPair.secretKey.length, 64)
        assert.deepEqual(Buffer.from(keyPair.secretKey.subarray(32)), Buffer.from(keyPair.publicKey))
        assert.equal(hapCrypto.ed25519Verify(message, hapCrypto.ed25519Sign(message, keyPair.secretKey), keyPair.publicKey), true)
      }
    })

    it('should not verify a changed message, another key or a public key that is no point on the curve', () => {
      const keyPair = hapCrypto.generateEd25519KeyPair()
      const message = crypto.randomBytes(64)
      const signature = hapCrypto.ed25519Sign(message, keyPair.secretKey)
      const changed = Buffer.from(message)
      changed[0] ^= 1
      assert.equal(hapCrypto.ed25519Verify(changed, signature, keyPair.publicKey), false)
      assert.equal(hapCrypto.ed25519Verify(message, signature, hapCrypto.generateEd25519KeyPair().publicKey), false)
      // The encoding of y = 2, for which the curve's equation gives no x: (y^2 - 1) / (d * y^2 + 1) has no square root modulo 2^255 - 19.
      assert.equal(hapCrypto.ed25519Verify(message, signature, Buffer.concat([
        Buffer.of(2),
        Buffer.alloc(31),
      ])), false)
    })

    it('should not verify a signature or public key of the wrong size', () => {
      const keyPair = hapCrypto.generateEd25519KeyPair()
      const message = crypto.randomBytes(16)
      const signature = hapCrypto.ed25519Sign(message, keyPair.secretKey)
      assert.equal(hapCrypto.ed25519Verify(message, signature.subarray(0, 63), keyPair.publicKey), false)
      assert.equal(hapCrypto.ed25519Verify(message, signature, keyPair.publicKey.subarray(0, 31)), false)
      assert.throws(() => hapCrypto.ed25519Sign(message, keyPair.secretKey.subarray(0, 32)))
    })
  })
})
