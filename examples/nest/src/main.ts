import 'reflect-metadata'
import { Module } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { AppModule } from './app.module'
import { ClientModule } from './client'

// The client is served by the running app only. The tests boot AppModule on
// its own, without a Vite server or a build.
@Module({ imports: [AppModule, ClientModule] })
class MainModule {}

const port = Number(process.env.PORT ?? 3033)
const app = await NestFactory.create(MainModule)
app.enableShutdownHooks()
await app.listen(port)
console.log(`Nest example on http://localhost:${port}`)
